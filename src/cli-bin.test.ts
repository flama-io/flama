import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { COMMAND_NAME } from "./version.js";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const compiledCli = join(projectRoot, "dist", "cli.js");
const { version: packageVersion } = JSON.parse(
  readFileSync(join(projectRoot, "package.json"), "utf8"),
) as { version: string };

let tempDir: string;
let symlinkPath: string;

beforeAll(() => {
  // dist/ is gitignored, so build it on demand when the test runs in a fresh checkout.
  if (!existsSync(compiledCli)) {
    execFileSync("npm", ["run", "build"], { cwd: projectRoot, stdio: "pipe" });
  }
  tempDir = mkdtempSync(join(tmpdir(), "flama-bin-"));
  symlinkPath = join(tempDir, COMMAND_NAME);
  symlinkSync(compiledCli, symlinkPath);
}, 60_000);

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("compiled CLI invoked through a symlink", () => {
  it("prints the version when run via a symlinked bin (npm i -g / npx style)", () => {
    const result = spawnSync(process.execPath, [symlinkPath, "--version"], {
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(packageVersion);
  });

  it("prints help when run via a symlinked bin without arguments", () => {
    const result = spawnSync(process.execPath, [symlinkPath], {
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: " + COMMAND_NAME);
  });

  /**
   * A module that is imported in the wrong order can crash the process while it
   * is still initialising — long before Commander prints anything. `audit` is
   * here because it is the command whose help once died that way, on a cycle
   * between the check registry and the module that reads the policy file.
   */
  it.each([["audit"], ["check"], ["verify"]])(
    "starts the whole module graph for `%s` before answering --help",
    (command) => {
      const result = spawnSync(process.execPath, [symlinkPath, command, "--help"], {
        encoding: "utf8",
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Usage: " + COMMAND_NAME);
    },
  );

  it("fails without a stack trace when the reader of its output goes away", async () => {
    const child = spawn(process.execPath, [symlinkPath, "--help"]);
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      errors += text;
    });
    // Closed before the CLI has started, so its first write has no reader.
    child.stdout.destroy();
    const [code] = (await once(child, "close")) as [number | null];

    expect(code).toBe(2);
    expect(errors).toBe("");
  });

  it("documents --base on the audit help, where the bar is read from", () => {
    const result = spawnSync(process.execPath, [symlinkPath, "audit", "--help"], {
      encoding: "utf8",
    });

    expect(result.stdout).toContain("--base <ref>");
  });

  it("runs the cache subcommands non-interactively via a symlinked bin", () => {
    const env = { ...process.env, FLAMA_CACHE_DIR: tempDir };

    const status = spawnSync(process.execPath, [symlinkPath, "cache", "status"], {
      encoding: "utf8",
      env,
    });
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("Database size:");
    expect(status.stdout).toContain("Cached packages:");

    const list = spawnSync(process.execPath, [symlinkPath, "cache", "list"], {
      encoding: "utf8",
      env,
    });
    expect(list.status).toBe(0);

    const clear = spawnSync(process.execPath, [symlinkPath, "cache", "clear", "--force"], {
      encoding: "utf8",
      env,
    });
    expect(clear.status).toBe(0);
    expect(clear.stdout).toContain("Cache cleared.");
  });
});
