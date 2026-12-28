import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readWorkspaceManifests, writeWorkspaceManifests } from "./workspace-manifests.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "flama-workspaces-"));
  dirs.push(dir);
  return dir;
};

const lock = (...paths: string[]): string =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: Object.fromEntries(["", ...paths].map((path) => [path, {}])),
  });

describe("readWorkspaceManifests", () => {
  const read = async (base: string, pr: string, files: Record<string, string>) =>
    readWorkspaceManifests(base, pr, async (path) => {
      const value = files[path];
      return value === undefined ? { ok: false, detail: "no such file" } : { ok: true, value };
    });

  it("takes the base version of every workspace, and none of the installed packages", async () => {
    const paths = ["apps/web", "node_modules/web", "apps/web/node_modules/left-pad"];
    const manifests = await read(lock(...paths), lock(...paths), {
      "apps/web/package.json": "base",
      "node_modules/web/package.json": "never read",
    });
    expect([...manifests]).toEqual([["apps/web/package.json", "base"]]);
  });

  it("removes a workspace that only the pull request has", async () => {
    const manifests = await read(lock("apps/web"), lock("apps/web", "apps/new"), {
      "apps/web/package.json": "base",
    });
    expect(manifests.get("apps/new/package.json")).toBeUndefined();
    expect(manifests.has("apps/new/package.json")).toBe(true);
  });

  it("ignores folders outside the project", async () => {
    const outside = lock("../other", "apps/../../other", "/etc");
    expect((await read(outside, outside, {})).size).toBe(0);
  });
});

describe("writeWorkspaceManifests", () => {
  it("replaces, creates and removes manifests", () => {
    const copy = folder();
    for (const name of ["web", "new"]) {
      mkdirSync(join(copy, "apps", name), { recursive: true });
      writeFileSync(join(copy, "apps", name, "package.json"), "pull request");
    }
    writeWorkspaceManifests(
      copy,
      new Map([
        ["apps/web/package.json", "base"],
        ["apps/gone/package.json", "base only"],
        ["apps/new/package.json", undefined],
      ]),
    );
    expect(readFileSync(join(copy, "apps/web/package.json"), "utf8")).toBe("base");
    expect(readFileSync(join(copy, "apps/gone/package.json"), "utf8")).toBe("base only");
    expect(existsSync(join(copy, "apps/new/package.json"))).toBe(false);
  });

  it("never writes through a link that leaves the copy", () => {
    const copy = folder();
    const outside = folder();
    writeFileSync(join(outside, "package.json"), "theirs");
    symlinkSync(outside, join(copy, "linked"));
    mkdirSync(join(copy, "app"));
    symlinkSync(join(outside, "package.json"), join(copy, "app", "package.json"));
    writeWorkspaceManifests(
      copy,
      new Map([
        ["linked/package.json", "base"],
        ["linked/deeper/package.json", "base"],
        ["app/package.json", "base"],
      ]),
    );
    expect(readFileSync(join(outside, "package.json"), "utf8")).toBe("theirs");
    expect(existsSync(join(outside, "deeper"))).toBe(false);
    expect(readFileSync(join(copy, "app/package.json"), "utf8")).toBe("base");
  });
});
