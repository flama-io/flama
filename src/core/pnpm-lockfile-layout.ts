/**
 * Reconstructing the install layout a `pnpm-lock.yaml` describes.
 *
 * A lockfile of pnpm's is a graph, and everything downstream of the diff —
 * `packageNameFromPath`, `ownerManifestPath`, the checks that report a path —
 * is written for npm's flat `node_modules` layout. This module walks the graph
 * the document reader produced and answers the two questions the layout needs:
 * which directories a package is installed at, and whether each of them is
 * production, development or optional.
 *
 * Two decisions are worth stating, because pnpm does not answer them:
 *
 * - **A peer-dependency suffix identifies a build, not a package.**
 *   `left-pad@1.0.0(react@18.0.0)` and `left-pad@1.0.0(react@19.0.0)` are one
 *   package at one version, resolved twice. What a pull request changes is the
 *   *package*, so instances are keyed by name and version and peer variants of
 *   one version collapse into a single entry.
 * - **Only an importer's edge makes a package direct.** A package reached only
 *   through another package is transitive wherever it sits, which is the rule
 *   `lockfile-snapshot.ts` already applies to npm.
 *
 * The paths invented here are the ones a reader can locate a package at, not
 * bytes on disk: Flama never installs, and a store path is used only where no
 * workspace claims the package.
 */

import type { LockfileEntry, LockfileSnapshot } from "./lockfile-snapshot.js";
import type { Graph, PnpmLockfileVersion } from "./pnpm-lockfile-document.js";
import { baseName, resolveFrom } from "./pnpm-lockfile-paths.js";

/** One package, installed once however many peers resolve it. */
interface Instance {
  readonly id: string;
  path: string;
  prod: boolean;
  directFrom: Set<string>;
  alias: string | undefined;
}

/** The walk: every package the importers reach becomes one instance. */
export function walk(version: PnpmLockfileVersion, graph: Graph): LockfileSnapshot {
  const instances = collect(graph);
  const entries = new Map<string, LockfileEntry>();

  for (const importer of graph.importers) {
    const names = new Set<string>();
    for (const edge of importer.edges) {
      names.add(edge.declared);
      names.add(edge.target);
    }
    entries.set(importer.dir, {
      name: importer.dir === "" ? undefined : baseName(importer.dir),
      version: undefined,
      integrity: undefined,
      resolved: undefined,
      link: importer.dir !== "",
      dev: false,
      optional: false,
      dependencies: names,
      commands: new Set<string>(),
      os: undefined,
      cpu: undefined,
    });
  }

  const taken = new Set<string>();
  // A workspace link whose directory pnpm did not list as an importer still
  // belongs to the repository; it is a link entry, with no version of its own.
  // Its name is the directory's last segment: pnpm's lockfile says where a
  // workspace lives, not what its own manifest calls it, so a member published
  // as `@acme/my-app` in `packages/my-app` reports as `my-app` here.
  for (const importer of graph.importers) {
    for (const edge of importer.edges) {
      const dir = edge.link === undefined ? undefined : resolveFrom(importer.dir, edge.link);
      if (dir === undefined || entries.has(dir) || graph.importers.some((i) => i.dir === dir)) {
        continue;
      }
      entries.set(dir, {
        name: baseName(dir),
        version: undefined,
        integrity: undefined,
        resolved: undefined,
        link: true,
        dev: false,
        optional: false,
        dependencies: new Set<string>(),
        commands: new Set<string>(),
        os: undefined,
        cpu: undefined,
      });
    }
  }
  for (const id of [...instances.keys()].sort()) {
    const instance = instances.get(id)!;
    instance.path = pathFor(instance, graph, taken);
    taken.add(instance.path);

    const pack = graph.packages.get(id);
    const dependencyNames = new Set(graph.edges.get(id)?.map((edge) => edge.target) ?? []);
    entries.set(
      instance.path,
      pack === undefined
        ? {
            name: baseName(instance.path),
            version: undefined,
            integrity: undefined,
            resolved: undefined,
            link: true,
            dev: false,
            optional: false,
            dependencies: dependencyNames,
            commands: new Set<string>(),
            os: undefined,
            cpu: undefined,
          }
        : {
            name: pack.name,
            version: pack.version,
            integrity: pack.integrity,
            resolved: pack.resolved,
            link: false,
            dev: !instance.prod || pack.dev,
            optional: pack.optional,
            dependencies: dependencyNames,
            commands: new Set<string>(),
            os: pack.os,
            cpu: pack.cpu,
          },
    );
  }

  return { lockfileVersion: version, entries };
}

/** The instances the importers reach, with the directories that reach them. */
function collect(graph: Graph): Map<string, Instance> {
  const instances = new Map<string, Instance>();
  const reach = (id: string): Instance => {
    const existing = instances.get(id);
    if (existing !== undefined) {
      return existing;
    }
    const created: Instance = {
      id,
      path: "",
      prod: false,
      directFrom: new Set(),
      alias: undefined,
    };
    instances.set(id, created);
    return created;
  };

  const seeds: string[] = [];
  for (const importer of graph.importers) {
    for (const edge of importer.edges) {
      if (edge.id === undefined) {
        continue;
      }
      const instance = reach(edge.id);
      instance.directFrom.add(importer.dir);
      if (edge.declared !== edge.target && instance.alias === undefined) {
        instance.alias = edge.declared;
      }
      if (!edge.dev) {
        seeds.push(edge.id);
      }
    }
  }

  const production = new Set<string>();
  const pending = [...seeds];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (production.has(id)) {
      continue;
    }
    production.add(id);
    reach(id).prod = true;
    for (const edge of graph.edges.get(id) ?? []) {
      if (edge.id !== undefined) {
        pending.push(edge.id);
      }
    }
  }

  // Every instance's own dependencies are installed, dev or not: a version
  // moved inside a dev dependency's tree is still a change to report, and a v6
  // single project declares everything under `devDependencies`, so this pass
  // is the whole of the graph there.
  //
  // The visited set is what makes this finish: packages depend on each other —
  // vitest's own tree, prisma's, astro's — and without it a cycle keeps pushing
  // the same two ids until the array runs out of length.
  const closure = [...instances.keys()];
  const visited = new Set<string>(closure);
  while (closure.length > 0) {
    const id = closure.pop()!;
    for (const edge of graph.edges.get(id) ?? []) {
      if (edge.id === undefined) {
        continue;
      }
      const instance = reach(edge.id);
      if (visited.has(instance.id)) {
        continue;
      }
      visited.add(instance.id);
      closure.push(instance.id);
    }
  }

  // A package the file holds and nothing above reached is still installed: the
  // dependencies of a local folder are one case. It counts as production, the
  // careful choice, so that a change to it is never left out.
  for (const [id, pack] of graph.packages) {
    if (!instances.has(id) && !pack.version.startsWith("file:")) {
      reach(id).prod = true;
    }
  }
  return instances;
}

/**
 * Where an instance is installed.
 *
 * The project root first, then the lowest workspace that declares it, so a path
 * a reader can locate wins over the store path; two packages wanting one path
 * is pnpm's job to have already solved, and the store path is the honest
 * fallback rather than a silent overwrite.
 */
function pathFor(instance: Instance, graph: Graph, taken: ReadonlySet<string>): string {
  const name = instance.alias ?? instance.id.slice(0, instance.id.lastIndexOf("@"));
  const owners = [...instance.directFrom].sort();
  for (const dir of ["", ...owners.filter((owner) => owner !== "")]) {
    if (dir !== "" && !owners.includes(dir)) {
      continue;
    }
    const path = dir === "" ? `node_modules/${name}` : `${dir}/node_modules/${name}`;
    if (!taken.has(path)) {
      return path;
    }
  }
  return `node_modules/.pnpm/${instance.id.replace(/\//gu, "+")}/node_modules/${name}`;
}
