/**
 * Unpacking the packages of a lockfile without npm.
 *
 * The archives come from a loopback registry. What matters most is the second
 * half: whatever npm could answer in another way has to be left to npm, with
 * nothing half installed.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { makeTree, writeFiles, type Files } from "./app-tree.test-helper.js";
import { startFakeRegistry, type FakeRegistry } from "./fake-registry.js";
import { Unpacker, unpackingRunner } from "./unpack-install.js";

let registry: FakeRegistry;
const integrity = new Map<string, string>();
let unpacker: Unpacker;
let requests = 0;

beforeAll(async () => {
  registry = await startFakeRegistry();
  for (const [name, version] of [
    ["one", "1.0.0"],
    ["one", "2.0.0"],
    ["two", "1.0.0"],
  ] as const) {
    await registry.addVersion(name, {
      version,
      files: { "package.json": JSON.stringify({ name, version }), "lib/index.js": "" },
    });
    const packument = (await (await fetch(`${registry.url}/${name}`)).json()) as {
      versions: Record<string, { dist: { integrity: string } }>;
    };
    integrity.set(`${name}@${version}`, packument.versions[version]?.dist.integrity ?? "");
  }
});
afterEach(() => unpacker.close());
afterAll(() => registry.close());

const pack = (name: string, version: string, more: object = {}): object => ({
  version,
  resolved: `${registry.url}/${name}/-/${name}-${version}.tgz`,
  integrity: integrity.get(`${name}@${version}`),
  ...more,
});

/** A project that depends on `one` and `two`, with `two` holding a `one` of its own. */
function project(
  change: (packages: Record<string, object>) => void = () => undefined,
  files: Files = {},
): string {
  const dependencies = { one: "^1.0.0", two: "^1.0.0" };
  const packages: Record<string, object> = {
    "": { name: "app", dependencies },
    "node_modules/one": pack("one", "1.0.0"),
    "node_modules/two": pack("two", "1.0.0"),
    "node_modules/two/node_modules/one": pack("one", "2.0.0"),
  };
  change(packages);
  return makeTree({
    "package.json": { name: "app", dependencies },
    "package-lock.json": { lockfileVersion: 3, packages },
    ...files,
  });
}

const unpack = (directory: string): Promise<string | undefined> => {
  requests = 0;
  unpacker = new Unpacker({
    registryUrl: registry.url,
    home: directory,
    fetchImpl: (...request) => {
      requests += 1;
      return fetch(...request);
    },
  });
  return unpacker.unpack(directory, 30_000);
};

const versionAt = (directory: string, path: string): unknown =>
  (JSON.parse(readFileSync(join(directory, path, "package.json"), "utf8")) as { version: unknown })
    .version;

describe("unpacking the packages of a lockfile", () => {
  it("puts every package where the lockfile says, and fetches each archive once", async () => {
    const first = project();
    expect(await unpack(first)).toBeUndefined();
    expect(versionAt(first, "node_modules/one")).toBe("1.0.0");
    expect(versionAt(first, "node_modules/two/node_modules/one")).toBe("2.0.0");
    expect(existsSync(join(first, "node_modules/two/lib/index.js"))).toBe(true);
    expect(requests).toBe(3);

    const second = project();
    expect(await unpacker.unpack(second, 30_000)).toBeUndefined();
    expect(versionAt(second, "node_modules/one")).toBe("1.0.0");
    expect(requests).toBe(3);
    unpacker.close();
    expect(versionAt(second, "node_modules/one")).toBe("1.0.0");
  });

  it("links workspaces and leaves out what npm leaves out", async () => {
    const directory = project(
      (packages) => {
        packages["node_modules/part"] = { resolved: "packages/part", link: true };
        packages["packages/part"] = { name: "part", version: "1.0.0" };
        packages["node_modules/other-os"] = pack("one", "1.0.0", {
          optional: true,
          os: ["none"],
          dependencies: { "only-there": "*" },
        });
        packages["node_modules/only-there"] = pack("one", "1.0.0", { optional: true });
        packages["node_modules/fits"] = pack("one", "1.0.0", { optional: true });
        packages["node_modules/two"] = pack("two", "1.0.0", {
          optionalDependencies: { "other-os": "*", fits: "*" },
        });
        packages["node_modules/two/node_modules/inside"] = { version: "1.0.0", inBundle: true };
      },
      { "packages/part/package.json": { name: "part", version: "1.0.0" } },
    );
    expect(await unpack(directory)).toBeUndefined();
    expect(realpathSync(join(directory, "node_modules/part"))).toBe(
      realpathSync(join(directory, "packages/part")),
    );
    expect(existsSync(join(directory, "node_modules/other-os"))).toBe(false);
    expect(existsSync(join(directory, "node_modules/only-there"))).toBe(false);
    expect(versionAt(directory, "node_modules/fits")).toBe("1.0.0");
  });

  it.each<[string, (packages: Record<string, object>) => void, Files]>([
    ["disagree about one", (p) => (p[""] = { dependencies: { one: "^2", two: "^1.0.0" } }), {}],
    [
      "asks for one ^2.0.0, not 1.0.0",
      (p) =>
        (p["node_modules/three"] = pack("two", "1.0.0", { peerDependencies: { one: "^2.0.0" } })),
      {},
    ],
    [
      "needs missing",
      (p) =>
        (p["node_modules/three"] = pack("two", "1.0.0", { peerDependencies: { missing: "*" } })),
      {},
    ],
    [
      "does not come from the public registry",
      (p) =>
        (p["node_modules/one"] = {
          version: "1.0.0",
          resolved: "git+ssh://git@example.test/one.git#0000000",
        }),
      {},
    ],
    [
      "not what the lockfile recorded",
      (p) =>
        (p["node_modules/one"] = pack("one", "1.0.0", { integrity: integrity.get("two@1.0.0") })),
      {},
    ],
    [
      "no usable hash",
      (p) => (p["node_modules/one"] = pack("one", "1.0.0", { integrity: undefined })),
      {},
    ],
    [
      "not made for this machine",
      (p) => (p["node_modules/one"] = pack("one", "1.0.0", { os: ["none"] })),
      {},
    ],
    ["unusual path", (p) => (p["node_modules/../../one"] = pack("one", "1.0.0")), {}],
    ["names the registry", () => undefined, { ".npmrc": "registry=https://npm.example.test/\n" }],
    [
      "override of one",
      () => undefined,
      {
        "package.json": {
          dependencies: { one: "^1.0.0", two: "^1.0.0" },
          overrides: { one: "1.0.0" }, // The copy inside `two` is 2.0.0.
        },
      },
    ],
  ])("leaves it to npm: %s", async (reason, change, files) => {
    const directory = project(change, files);
    expect(await unpack(directory)).toContain(reason);
    expect(existsSync(join(directory, "node_modules"))).toBe(false);
  });

  it("writes nothing through a link that leads out of the project", async () => {
    const outside = makeTree({ "keep.txt": "" });
    const directory = project((packages) => {
      packages["packages/part/node_modules/one"] = pack("one", "1.0.0");
    });
    mkdirSync(join(directory, "packages"));
    symlinkSync(outside, join(directory, "packages/part"), "dir");
    expect(await unpack(directory)).toContain("outside the project");
    expect(existsSync(join(outside, "node_modules"))).toBe(false);
  });

  it("starts npm only when it cannot unpack them", async () => {
    const calls: string[] = [];
    const log: string[] = [];
    unpacker = new Unpacker({ registryUrl: registry.url, home: makeTree({}) });
    const run = unpackingRunner(
      unpacker,
      (request) => {
        calls.push([request.command, ...(request.args ?? [])].join(" "));
        return Promise.resolve({ exitCode: 1, timedOut: false, crashed: false, outputBytes: 0 });
      },
      (message) => log.push(message),
    );
    const good = project();
    const bad = project((packages) => delete packages["node_modules/one"]);
    writeFiles(bad, { "package.json": { dependencies: { one: "^3.0.0" } } });
    const request = { command: "npm", args: ["ci"], timeoutMs: 30_000 };
    expect((await run({ ...request, cwd: good, env: {} })).exitCode).toBe(0);
    expect(calls).toEqual([]);
    expect((await run({ ...request, cwd: bad, env: {} })).exitCode).toBe(1);
    expect(calls).toEqual(["npm ci"]);
    expect(log.join()).toContain("disagree about one");
  });
});
