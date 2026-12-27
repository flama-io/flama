/**
 * Tests for the child-process environment allowlist.
 *
 * The rule these tests pin: the build and test commands the `check` command
 * runs receive the minimum environment that lets npm and node work, and
 * nothing else — no token, no credential, no Flama switch.
 */

import { describe, expect, it } from "vitest";

import { childEnvironment } from "./child-env.js";

describe("childEnvironment", () => {
  it("keeps the allowlisted basics", () => {
    const child = childEnvironment({
      PATH: "/usr/local/bin",
      HOME: "/home/tester",
      LANG: "C.UTF-8",
      TZ: "UTC",
      TMPDIR: "/tmp",
      CI: "true",
    });
    expect(child["PATH"]).toBe("/usr/local/bin");
    expect(child["HOME"]).toBe("/home/tester");
    expect(child["LANG"]).toBe("C.UTF-8");
    expect(child["TZ"]).toBe("UTC");
    expect(child["TMPDIR"]).toBe("/tmp");
    expect(child["CI"]).toBe("true");
  });

  it("drops every credential-looking variable", () => {
    const child = childEnvironment({
      PATH: "/usr/bin",
      NPM_TOKEN: "npm-secret",
      NODE_AUTH_TOKEN: "node-secret",
      NPM_CONFIG__AUTHTOKEN: "npm-config-secret",
      GITHUB_TOKEN: "gh-secret",
      GH_TOKEN: "gh-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      AWS_SESSION_TOKEN: "aws-session",
      AZURE_CREDENTIALS: "azure-secret",
      AZURE_CLIENT_SECRET: "azure-secret",
      SSH_AUTH_SOCK: "/tmp/ssh-agent",
      SSH_PRIVATE_KEY: "key-material",
      DOCKER_AUTH: "docker-secret",
      DATABASE_URL: "postgres://user:pass@host/db",
      OPENAI_API_KEY: "openai-secret",
      ANTHROPIC_API_KEY: "anthropic-secret",
    });
    expect(Object.keys(child)).toEqual(["PATH"]);
  });

  it("drops Flama's own switches and cache settings", () => {
    const child = childEnvironment({
      PATH: "/usr/bin",
      FLAMA_CACHE_DIR: "/home/tester/.cache/flama",
      FLAMA_OFFLINE: "1",
      FLAMA_REGISTRY_URL: "https://registry.example",
      FLAMA_ALLOW_UNCOVERED_MERGE: "1",
      FLAMA_BUILD_COMMAND: "make build",
      FLAMA_TEST_COMMAND: "make check",
    });
    expect(Object.keys(child)).toEqual(["PATH"]);
  });

  it("skips variables the parent does not set", () => {
    const child = childEnvironment({ PATH: "/usr/bin", HOME: undefined });
    expect(child["PATH"]).toBe("/usr/bin");
    expect("HOME" in child).toBe(false);
  });

  it("returns a fresh record, not a view of the parent", () => {
    const parent: NodeJS.ProcessEnv = { PATH: "/usr/bin", NPM_TOKEN: "secret" };
    const child = childEnvironment(parent);
    child["PATH"] = "/tampered";
    child["EXTRA"] = "added";
    expect(parent["PATH"]).toBe("/usr/bin");
    expect("EXTRA" in parent).toBe(false);
    expect(childEnvironment({})["PATH"]).toBeUndefined();
  });
});
