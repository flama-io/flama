/**
 * What a chain of a TypeScript app's own files delivers out of a package.
 *
 * A use the app writes behind its own code counts as a use: `src/orders.ts`
 * taking `trim` from `@/lib`, where `src/lib.ts` writes
 * `export { trim } from "widget"`, is a use of the package's `trim`. What each
 * file forwards follows through those re-exports until it stops changing, and
 * the result is reported against the file the app writes it in — the line a
 * reader can change, rather than the line the re-export happens to sit on.
 *
 * Reading a single file's imports is `ts-import-facts.ts`; this module only
 * joins what the files say to each other.
 */

import type { UsageImport } from "./app-usage.js";
import type { Delivery, FileFacts } from "./ts-import-facts.js";

/**
 * How many times the re-export chains are followed before the answer is given up
 * on.
 *
 * Each pass only adds names, so any chain of any length settles within a
 * handful of passes; the cap exists so a cycle cannot spin forever, and a scan
 * that hits it says so rather than answering as if the chain had ended.
 */
export const MAX_PASSES = 12;

/** What a file passes on from the package, keyed by the name consumers write. */
export type Exports = ReadonlyMap<string, Delivery>;

/**
 * What each file forwards out of the package, keyed by the name its consumers
 * write, followed through own re-exports until it stops changing.
 *
 * A file's exports depend on the exports of the files it re-exports, so one pass
 * only answers a chain of one; each further pass carries one more hop, and the
 * loop stops when a pass changes nothing. `settled` is false when the pass cap
 * was reached first, which means some names are missing.
 */
export function forwardsOfPackage(facts: ReadonlyMap<string, FileFacts>): {
  exportsOf: Map<string, Exports>;
  wildcards: Map<string, ReadonlySet<string>>;
  settled: boolean;
} {
  const exportsOf = new Map<string, Exports>();
  const wildcards = new Map<string, ReadonlySet<string>>();
  for (const file of facts.keys()) {
    exportsOf.set(file, new Map());
    wildcards.set(file, new Set());
  }
  let settled = false;

  for (let pass = 0; pass <= MAX_PASSES; pass += 1) {
    let changed = false;
    for (const [file, own] of facts) {
      const delivered = new Map<string, Delivery>();
      const forwards = new Set<string>();
      for (const forward of own.forwarded) {
        delivered.set(forward.name, {
          name: forward.name,
          subpath: forward.subpath,
          names: forward.names,
        });
      }
      for (const forward of own.ownForwards) {
        // `export { cut } from "./lib"` passes on the one name `./lib` delivers
        // under that name; every other name in the file stays where it is.
        const delivery = exportsOf.get(forward.target)?.get(forward.alias);
        if (delivery !== undefined) {
          delivered.set(forward.alias, delivery);
        }
        for (const subpath of wildcards.get(forward.target) ?? []) {
          forwards.add(subpath);
        }
      }
      for (const subpath of own.packageStars) {
        forwards.add(subpath);
      }
      for (const target of own.starTargets) {
        for (const [alias, delivery] of exportsOf.get(target) ?? []) {
          delivered.set(alias, delivery);
        }
        for (const subpath of wildcards.get(target) ?? []) {
          forwards.add(subpath);
        }
      }
      if (!sameDeliveries(exportsOf.get(file) ?? new Map(), delivered)) {
        exportsOf.set(file, delivered);
        changed = true;
      }
      const before = wildcards.get(file) ?? new Set<string>();
      if (![...before].every((subpath) => forwards.has(subpath)) || forwards.size !== before.size) {
        wildcards.set(file, forwards);
        changed = true;
      }
    }
    if (!changed) {
      settled = true;
      break;
    }
  }
  return { exportsOf, wildcards, settled };
}

/** Whether two re-export tables carry the same names out of the package. */
function sameDeliveries(left: Exports, right: Exports): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [alias, delivery] of left) {
    const other = right.get(alias);
    if (other === undefined) {
      return false;
    }
    if (
      other.subpath !== delivery.subpath ||
      other.names.length !== delivery.names.length ||
      other.names.some((name, index) => name !== delivery.names[index])
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Turns what each file imports, and what the files it imports forward, into the
 * uses of the package to report.
 *
 * A use reached through the app's own code is reported against the file that
 * writes it: a reader fixing the break has to change that line, and a line in
 * `src/lib.ts` that merely re-exports is not where the app commits to a name.
 */
export function collectImports(
  facts: ReadonlyMap<string, FileFacts>,
  exportsOf: ReadonlyMap<string, Exports>,
  wildcards: ReadonlyMap<string, ReadonlySet<string>>,
): UsageImport[] {
  const imports = new Map<string, UsageImport>();
  const push = (found: UsageImport): void => {
    const key = `${found.file}:${String(found.line)}:${found.specifier}:${found.subpath}`;
    const existing = imports.get(key);
    if (existing === undefined) {
      imports.set(key, found);
      return;
    }
    // Two records for one line and one subpath: `import * as lib from "@/lib"`
    // where `lib` both names and star-forwards the package produces a named
    // record and a whole-module one. The line does both, so the flags are folded
    // together rather than the second record dropped.
    imports.set(key, {
      ...existing,
      typeOnly: existing.typeOnly || found.typeOnly,
      usesDefault: existing.usesDefault || found.usesDefault,
      usesWholeModule: existing.usesWholeModule || found.usesWholeModule,
      named: [...new Set([...existing.named, ...found.named])].sort(),
    });
  };

  for (const own of facts.values()) {
    for (const found of own.direct) {
      push(found);
    }
  }
  for (const [file, own] of facts) {
    for (const edge of own.edges) {
      const delivered = exportsOf.get(edge.target) ?? new Map();
      const forwards = wildcards.get(edge.target) ?? new Set<string>();
      const aliases = new Set<string>();
      for (const binding of edge.bindings) {
        if (binding.imported === "*") {
          aliases.add("*");
        } else {
          aliases.add(binding.alias);
        }
      }
      const takesAll = edge.usesWholeModule || aliases.has("*");
      const bySubpath = new Map<string, Set<string>>();
      const wholeSubpaths = new Set<string>();
      for (const [alias, delivery] of delivered) {
        if (!takesAll && !aliases.has(alias)) {
          continue;
        }
        const names = bySubpath.get(delivery.subpath) ?? new Set<string>();
        for (const name of delivery.names) {
          names.add(name);
        }
        bySubpath.set(delivery.subpath, names);
      }
      // A file that forwards a package wholesale (`export * from "pkg/deep"`)
      // hands that package's names on to whoever imports it, and which of the
      // names the app writes came from where cannot be settled from this file.
      // They are reported against what the file forwards whole: naming a use
      // the app might get from somewhere else costs a check, missing a real one
      // costs the break.
      for (const subpath of forwards) {
        if (takesAll) {
          wholeSubpaths.add(subpath);
          continue;
        }
        const names = bySubpath.get(subpath) ?? new Set<string>();
        for (const alias of aliases) {
          if (alias !== "*") {
            names.add(alias);
          }
        }
        bySubpath.set(subpath, names);
      }
      for (const [subpath, names] of bySubpath) {
        push({
          file,
          line: edge.line,
          specifier: edge.specifier,
          subpath,
          form: edge.form,
          importerForm: edge.importerForm,
          typeOnly: edge.typeOnly,
          usesDefault: false,
          usesWholeModule: false,
          named: [...names].sort(),
        });
      }
      for (const subpath of wholeSubpaths) {
        push({
          file,
          line: edge.line,
          specifier: edge.specifier,
          subpath,
          form: edge.form,
          importerForm: edge.importerForm,
          typeOnly: edge.typeOnly,
          usesDefault: false,
          usesWholeModule: true,
          named: [],
        });
      }
    }
  }

  return [...imports.values()].sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.line - right.line ||
      left.specifier.localeCompare(right.specifier),
  );
}
