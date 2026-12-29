import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import { PACKAGE_NAME } from "./version.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Record<
  string,
  unknown
>;

describe("package metadata", () => {
  it("has all required metadata fields", () => {
    expect(pkg["name"]).toBe(PACKAGE_NAME);
    expect(pkg["version"]).toMatch(/^\d+\.\d+\.\d+/);
    expect(pkg["description"]).toBeTruthy();
    expect(pkg["license"]).toBe("MIT");
    expect(pkg["author"]).toBeTruthy();
    expect(pkg["keywords"]).toBeInstanceOf(Array);
    expect((pkg["keywords"] as string[]).length).toBeGreaterThan(0);
    expect(pkg["repository"]).toMatchObject({ type: "git" });
    expect(pkg["bugs"]).toMatchObject({ url: expect.any(String) });
    expect(pkg["homepage"]).toBeTruthy();
  });

  it("requires Node.js >= 22.13.0 (the commander@15 floor; SQLite goes through better-sqlite3, not the experimental node:sqlite)", () => {
    expect(pkg["engines"]).toEqual({ node: ">=22.13.0" });
  });

  it("exposes the flama CLI bin pointing at dist/", () => {
    expect(pkg["bin"]).toEqual({ flama: "dist/cli.js" });
  });

  it("publishes dist/, helpers/, README.md and LICENSE via the files array", () => {
    expect(pkg["files"]).toEqual(["dist", "helpers", "!**/__pycache__", "README.md", "LICENSE"]);
  });

  it("does not declare itself as a dependency", () => {
    const deps = (pkg["dependencies"] ?? {}) as Record<string, string>;
    expect(deps[pkg["name"] as string]).toBeUndefined();
    expect(Object.keys(deps).sort()).toEqual([
      "@anthropic-ai/sdk",
      "better-sqlite3",
      "chalk",
      "cli-table3",
      "commander",
      "tar",
      "ts-morph",
    ]);
  });

  it("runs build and tests before publishing", () => {
    const scripts = pkg["scripts"] as Record<string, string>;
    expect(scripts["prepublishOnly"]).toContain("build");
    expect(scripts["prepublishOnly"]).toContain("test");
    expect(scripts["build"]).toContain("tsc");
  });
});
