/**
 * Installing a copy of the project without npm, for a run that only inspects.
 *
 * The lockfile says where every package goes and which archive it is. Reading
 * needs nothing more: each archive is fetched, checked against the hash in the
 * lockfile and unpacked in its place. No program starts, and a package that both
 * sides hold is fetched and unpacked once.
 *
 * Only the plain case is done here. Whenever npm could come to another result (a
 * lockfile that does not match the manifest, peer ranges that conflict, a package
 * from git, a registry with a login) {@link Unpacker.unpack} gives the reason, and
 * npm installs as before. So a fast answer never replaces a different one.
 *
 * One difference is meant: npm can refuse a project that asks for another version of
 * Node than the one Flama runs on. Nothing is run here, so that does not matter.
 */

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve, sep } from "node:path";

import { x as extract } from "tar";

import type { CommandRunner } from "./build-test-spawn.js";
import {
  createDownloadDeadline,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  readBoundedBody,
} from "./download-limits.js";
import { fits } from "./platform.js";
import { DEFAULT_REGISTRY_URL, fetchWithRetry } from "./resolver.js";
import { satisfies } from "./semver-range.js";
import { assertTarballEntriesAreSafe, payloadDir } from "./tarball-extract.js";

/** How many packages are fetched and unpacked at the same time. */
const AT_ONCE = 12;

type Fields = Readonly<Record<string, unknown>>;

/** Why npm has to do this install. */
class NeedsNpm extends Error {}

function fieldsOf(value: unknown): Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : {};
}

function own(fields: Fields, key: string): unknown {
  return Object.hasOwn(fields, key) ? fields[key] : undefined;
}

function readJson(file: string): Fields {
  return fieldsOf(JSON.parse(readFileSync(file, "utf8")) as unknown);
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

/** The manifests and the lockfile must ask for the same, or npm refuses the install. */
function assertManifestsMatch(directory: string, packages: Fields): void {
  for (const [path, value] of Object.entries(packages)) {
    const entry = fieldsOf(value);
    if (path.split("/").includes("node_modules")) continue;
    const manifest = readJson(join(directory, path, "package.json"));
    if (path === "") assertOverridesApplied(manifest, packages);
    for (const field of DEPENDENCY_FIELDS) {
      const asked = fieldsOf(own(manifest, field));
      const locked = fieldsOf(own(entry, field));
      const names = new Set([...Object.keys(asked), ...Object.keys(locked)]);
      for (const name of names) {
        // npm moves a name that is in both lists to the optional ones.
        if (field === "dependencies" && name in fieldsOf(own(manifest, "optionalDependencies"))) {
          continue;
        }
        if (own(asked, name) !== own(locked, name)) {
          throw new NeedsNpm(`${path || "package.json"} and the lockfile disagree about ${name}`);
        }
      }
    }
  }
}

/**
 * An override leaves no trace in the lockfile, so what is installed has to show that
 * it was applied. Only the simple form, one version for every copy, is read here.
 */
function assertOverridesApplied(manifest: Fields, packages: Fields): void {
  for (const [name, wanted] of Object.entries(fieldsOf(own(manifest, "overrides")))) {
    const range =
      typeof wanted === "string" && wanted.startsWith("$")
        ? DEPENDENCY_FIELDS.map((field) =>
            own(fieldsOf(own(manifest, field)), wanted.slice(1)),
          ).find((found) => found !== undefined)
        : wanted;
    const copies = Object.entries(packages).filter(([path]) =>
      `/${path}`.endsWith(`/node_modules/${name}`),
    );
    const applied =
      typeof range === "string" &&
      // `name@^1` picks some of the copies.
      name.lastIndexOf("@") < 1 &&
      copies.every(([, entry]) => {
        const version = own(fieldsOf(entry), "version");
        return typeof version === "string" && satisfies(version, range) === true;
      });
    if (!applied)
      throw new NeedsNpm(`only npm can tell whether the override of ${name} is applied`);
  }
}

/** The lockfile path that `name` resolves to from the package at `path`. */
function resolveFrom(packages: Fields, path: string, name: string): string | undefined {
  for (let at = path; ;) {
    const candidate = posix.join(at, "node_modules", name);
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (at === "") return undefined;
    const up = at.lastIndexOf("/node_modules/");
    at = up !== -1 ? at.slice(0, up) : "";
  }
}

/**
 * The packages that something asks for on this machine.
 *
 * npm leaves out an optional package made for another machine, and then also what
 * only that one needs. A package npm would not install must not be found here.
 */
function installedHere(packages: Fields): ReadonlySet<string> {
  const queue = Object.keys(packages).filter((path) => {
    const entry = fieldsOf(own(packages, path));
    return own(entry, "optional") !== true && own(entry, "devOptional") !== true;
  });
  const found = new Set(queue);
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    const entry = fieldsOf(own(packages, path));
    for (const field of DEPENDENCY_FIELDS) {
      for (const name of Object.keys(fieldsOf(own(entry, field)))) {
        const next = resolveFrom(packages, path, name);
        if (next === undefined || found.has(next)) continue;
        if (!fitsHere(fieldsOf(own(packages, next)))) continue;
        found.add(next);
        queue.push(next);
      }
    }
  }
  return found;
}

/** npm may refuse packages whose peer ranges conflict, so it gets to decide. */
function assertPeersFit(packages: Fields): void {
  for (const [path, value] of Object.entries(packages)) {
    const entry = fieldsOf(value);
    const meta = fieldsOf(own(entry, "peerDependenciesMeta"));
    for (const [name, range] of Object.entries(fieldsOf(own(entry, "peerDependencies")))) {
      const optional = own(fieldsOf(own(meta, name)), "optional") === true;
      const found = resolveFrom(packages, path, name);
      if (found === undefined) {
        if (optional || own(entry, "optional") === true) continue;
        throw new NeedsNpm(`${path} needs ${name}, which is not in the lockfile`);
      }
      const target = fieldsOf(own(packages, found));
      if (own(target, "link") === true) continue;
      const version = own(target, "version");
      if (
        typeof version !== "string" ||
        typeof range !== "string" ||
        satisfies(version, range) !== true
      ) {
        throw new NeedsNpm(`${path} asks for ${name} ${String(range)}, not ${String(version)}`);
      }
    }
  }
}

/** Settings that send npm to another registry, or give it a login for one. */
function assertPublicRegistry(directory: string, home: string, registryUrl: string): void {
  const texts = [join(directory, ".npmrc"), join(home, ".npmrc")].map((file) =>
    existsSync(file) ? readFileSync(file, "utf8") : "",
  );
  for (const [, host] of texts.join("\n").matchAll(/\/\/([^/\s:]+)/g)) {
    if (host !== "registry.npmjs.org" && host !== new URL(registryUrl).hostname)
      throw new NeedsNpm(`.npmrc names the registry ${host}`);
  }
}

/**
 * An SRI value npm writes: the strongest hash of the ones it lists. Old lockfiles
 * have `sha1` for some packages, and npm installs those too.
 */
function hashFrom(integrity: unknown): { algorithm: string; digest: string } | undefined {
  if (typeof integrity !== "string") return undefined;
  for (const algorithm of ["sha512", "sha384", "sha256", "sha1"]) {
    const found = integrity.split(/\s+/).find((one) => one.startsWith(`${algorithm}-`));
    if (found !== undefined) return { algorithm, digest: found.slice(algorithm.length + 1) };
  }
  return undefined;
}

/** Puts the files of `from` at `to`: as hard links, which cost no space or time. */
function place(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) {
      place(source, target);
      continue;
    }
    try {
      linkSync(source, target);
    } catch {
      cpSync(source, target);
    }
  }
}

/** Runs `work` on every item, a few at a time; the first failure ends it. */
async function forEachLimited<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    for (let item = items[next++]; item !== undefined && !failed; item = items[next++]) {
      try {
        await work(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
}

/** What an {@link Unpacker} reads from. */
export interface UnpackerOptions {
  /** The registry the archives may come from; npm's public one when not given. */
  readonly registryUrl?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  /** Where npm keeps its settings and its cache; the user's home when not given. */
  readonly home?: string;
}

/** Unpacks the packages of lockfiles, each archive once. */
export class Unpacker {
  readonly #store = mkdtempSync(join(tmpdir(), "flama-packages-"));
  readonly #unpacked = new Map<string, Promise<string>>();
  readonly #options: UnpackerOptions;
  readonly #home: string;

  constructor(options: UnpackerOptions = {}) {
    this.#options = options;
    this.#home = options.home ?? homedir();
  }

  /** Removes everything that was unpacked. Copies made from it stay. */
  close(): void {
    rmSync(this.#store, { recursive: true, force: true });
  }

  /**
   * Fills `node_modules` in `directory` from the lockfile there.
   *
   * @returns why npm has to do it instead, with no `node_modules` left behind; or
   *   `undefined` when everything is in place.
   */
  async unpack(directory: string, timeoutMs: number): Promise<string | undefined> {
    const made = new Set<string>();
    try {
      const lockfile = ["npm-shrinkwrap.json", "package-lock.json"].find((name) =>
        existsSync(join(directory, name)),
      );
      if (lockfile === undefined) return "there is no lockfile";
      const packages = fieldsOf(own(readJson(join(directory, lockfile)), "packages"));
      assertManifestsMatch(directory, packages);
      assertPeersFit(packages);
      assertPublicRegistry(
        directory,
        this.#home,
        this.#options.registryUrl ?? DEFAULT_REGISTRY_URL,
      );

      const wanted = installedHere(packages);
      const root = realpathSync(directory);
      const archives: { to: string; url: string; integrity: unknown }[] = [];
      // A package before the ones inside it.
      for (const path of Object.keys(packages).sort()) {
        const segments = path.split("/");
        if (!segments.includes("node_modules")) continue;
        if (segments.some((one) => one === "" || one === "." || one === "..")) {
          throw new NeedsNpm(`the lockfile has an unusual path: ${path}`);
        }
        const entry = fieldsOf(own(packages, path));
        // It is in the archive of the package around it.
        if (own(entry, "inBundle") === true || !wanted.has(path)) continue;
        if (!fitsHere(entry)) {
          if (own(entry, "optional") === true) continue;
          throw new NeedsNpm(`${path} is not made for this machine`);
        }
        made.add(posix.join(path.slice(0, path.indexOf("node_modules")), "node_modules"));
        const to = join(root, path);
        assertInside(root, to);
        const resolved = own(entry, "resolved");
        if (own(entry, "link") === true) {
          const target = resolve(root, String(resolved));
          assertInside(root, join(target, "package.json"));
          mkdirSync(dirname(to), { recursive: true });
          symlinkSync(relative(realpathSync(dirname(to)), target), to, "dir");
          continue;
        }
        archives.push({
          to,
          url: this.#publicUrl(path, resolved),
          integrity: own(entry, "integrity"),
        });
      }

      const deadline = createDownloadDeadline(timeoutMs);
      try {
        const from = new Map<string, string>();
        await forEachLimited(archives, async ({ to, url, integrity }) => {
          from.set(to, await this.#package(url, integrity, deadline));
        });
        for (const { to } of archives) place(from.get(to) ?? "", to);
      } finally {
        deadline.cancel();
      }
      return undefined;
    } catch (error) {
      for (const path of made) rmSync(join(directory, path), { recursive: true, force: true });
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** The address of an archive, when it is one that needs no login. */
  #publicUrl(path: string, resolved: unknown): string {
    const allowed = [DEFAULT_REGISTRY_URL, this.#options.registryUrl ?? DEFAULT_REGISTRY_URL];
    const url = typeof resolved === "string" && URL.canParse(resolved) ? new URL(resolved) : null;
    if (url === null || !allowed.some((one) => new URL(one).origin === url.origin)) {
      throw new NeedsNpm(`${path} does not come from the public registry`);
    }
    return url.href;
  }

  /** The directory that holds the unpacked archive. */
  #package(
    url: string,
    integrity: unknown,
    deadline: ReturnType<typeof createDownloadDeadline>,
  ): Promise<string> {
    const hash = hashFrom(integrity);
    if (hash === undefined) throw new NeedsNpm(`the lockfile has no usable hash for ${url}`);
    const key = `${hash.algorithm}-${hash.digest}`;
    const known = this.#unpacked.get(key);
    if (known !== undefined) return known;
    const work = async (): Promise<string> => {
      const matches = (bytes: Uint8Array): boolean =>
        createHash(hash.algorithm).update(bytes).digest("base64") === hash.digest;
      let bytes = await fromNpmCache(hash, this.#home);
      if (bytes === undefined || !matches(bytes)) {
        if (process.env["FLAMA_OFFLINE"] !== undefined) {
          throw new NeedsNpm(`${url} is not in npm's cache, and this run is offline`);
        }
        const response = await fetchWithRetry(
          url,
          {
            maxRetries: 1,
            ...(this.#options.fetchImpl === undefined
              ? {}
              : { fetchImpl: this.#options.fetchImpl }),
          },
          deadline,
        );
        if (!response.ok) throw new NeedsNpm(`${url} answered HTTP ${String(response.status)}`);
        bytes = await readBoundedBody(response, {
          maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
          deadline,
          part: "archive",
        });
        if (!matches(bytes)) throw new NeedsNpm(`${url} is not what the lockfile recorded`);
      }
      const place = join(this.#store, createHash("sha256").update(key).digest("hex"));
      const archive = `${place}.tgz`;
      mkdirSync(place);
      writeFileSync(archive, bytes);
      await assertTarballEntriesAreSafe(archive, place);
      await extract({ file: archive, cwd: place });
      rmSync(archive);
      return payloadDir(place);
    };
    const started = work();
    this.#unpacked.set(key, started);
    return started;
  }
}

/** An archive npm has already fetched, usually by the install before this run. */
async function fromNpmCache(
  { algorithm, digest }: { algorithm: string; digest: string },
  home: string,
): Promise<Uint8Array | undefined> {
  const hex = Buffer.from(digest, "base64").toString("hex");
  const file = join(
    home,
    ".npm",
    "_cacache",
    "content-v2",
    algorithm,
    hex.slice(0, 2),
    hex.slice(2, 4),
  );
  try {
    return new Uint8Array(await readFile(join(file, hex.slice(4))));
  } catch {
    return undefined;
  }
}

/** Whether npm would install the package on this machine. */
function fitsHere(entry: Fields): boolean {
  if (!fits(own(entry, "os"), process.platform) || !fits(own(entry, "cpu"), process.arch)) {
    return false;
  }
  const libc = own(entry, "libc");
  if (libc === undefined || process.platform !== "linux") return true;
  return fits(libc, machineLibc());
}

let knownLibc: string | undefined;

/** The C library of this Linux machine. The report is slow to make, so it is made once. */
function machineLibc(): string {
  if (knownLibc === undefined) {
    const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
    knownLibc = report.header?.glibcVersionRuntime === undefined ? "musl" : "glibc";
  }
  return knownLibc;
}

/** A link in the project must not lead a package out of the copy. */
function assertInside(root: string, path: string): void {
  let existing = dirname(path);
  while (!existsSync(existing)) existing = dirname(existing);
  const real = realpathSync(existing);
  if (real !== root && !real.startsWith(root + sep)) {
    throw new NeedsNpm(`${relative(root, path)} is outside the project`);
  }
}

/** Runs commands as `run` does, but unpacks the packages itself where npm would install them. */
export function unpackingRunner(
  unpacker: Unpacker,
  run: CommandRunner,
  log: (message: string) => void,
): CommandRunner {
  return async (request) => {
    if (request.command !== "npm" || request.args?.[0] !== "ci") return run(request);
    const reason = await unpacker.unpack(request.cwd, request.timeoutMs);
    if (reason === undefined) {
      return { exitCode: 0, timedOut: false, crashed: false, outputBytes: 0 };
    }
    log(`npm installs the packages: ${reason}`);
    return run(request);
  };
}
