import { describe, expect, it } from "vitest";

import { parseMergePolicy } from "./policy.js";
import { POLICY_PATH, SCRIPT_NAME, STARTER_POLICY, planInit, type InitInput } from "./init-plan.js";
import { WORKFLOW_PATH, renderWorkflow } from "./workflow.js";

function input(overrides: Partial<InitInput> = {}): InitInput {
  return {
    packageJson: JSON.stringify({ name: "thing", scripts: { test: "vitest run" } }, null, 2),
    workflow: undefined,
    policy: undefined,
    flamaVersion: "0.1.0",
    baseBranch: "main",
    ...overrides,
  };
}

/** The change planned for one path, or `undefined` when there is none. */
function changeFor(plan: ReturnType<typeof planInit>, path: string) {
  return plan.changes.find((change) => change.path === path);
}

/** The `scripts` of a planned `package.json`. */
function scriptsOf(plan: ReturnType<typeof planInit>): Record<string, string> {
  const change = changeFor(plan, "package.json");
  return (
    (JSON.parse(change?.desired ?? "{}") as { scripts?: Record<string, string> }).scripts ?? {}
  );
}

describe("the starter policy", () => {
  it("asks for review by default", () => {
    expect(STARTER_POLICY).toContain('"reportOnly": true');
    expect(STARTER_POLICY).toContain('"allowUncoveredMerge": false');
  });

  it("is a policy the check command accepts", () => {
    const parsed = parseMergePolicy(STARTER_POLICY);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.policy.reportOnly).toBe(true);
      expect(parsed.policy.allowUncoveredMerge).toBe(false);
      expect(parsed.policy.minimumReleaseAgeDays).toBe(7);
    }
  });

  it("lives under the name the check reads", async () => {
    const { POLICY_FILE_NAME } = await import("./policy.js");
    expect(POLICY_PATH).toBe(POLICY_FILE_NAME);
  });
});

describe("planInit on a repository without Flama", () => {
  const plan = planInit(input());

  it("plans all three files", () => {
    expect(plan.changes.map((change) => change.path).sort()).toEqual(
      [POLICY_PATH, WORKFLOW_PATH, "package.json"].sort(),
    );
    expect(plan.problems).toEqual([]);
  });

  it("creates the workflow and the policy rather than replacing anything", () => {
    expect(changeFor(plan, WORKFLOW_PATH)?.action).toBe("create");
    expect(changeFor(plan, WORKFLOW_PATH)?.current).toBeUndefined();
    expect(changeFor(plan, POLICY_PATH)?.action).toBe("create");
  });

  it("adds the script and keeps every other script", () => {
    expect(changeFor(plan, "package.json")?.action).toBe("replace");
    expect(scriptsOf(plan)).toEqual({
      test: "vitest run",
      [SCRIPT_NAME]: "flama check --base origin/main",
    });
  });

  it("points the script at the base branch it was given", () => {
    const other = planInit(input({ baseBranch: "release/2" }));
    expect(scriptsOf(other)[SCRIPT_NAME]).toContain("--base origin/release/2");
  });

  it("gives every change a diff to show", () => {
    for (const change of plan.changes) {
      expect(change.reason.length, change.path).toBeGreaterThan(0);
      if (change.action !== "keep") {
        expect(change.desired, change.path).toBeDefined();
        // A change with no "before" is a new file, which is a diff too.
        expect(change.current === undefined || change.current.length > 0, change.path).toBe(true);
      }
    }
  });
});

describe("planInit on a repository that already has Flama", () => {
  it("adds nothing when everything is already in place", () => {
    const plan = planInit(
      input({
        packageJson: JSON.stringify(
          { scripts: { [SCRIPT_NAME]: "flama check --base origin/main" } },
          null,
          2,
        ),
        workflow: renderWorkflow({ flamaVersion: "0.1.0" }),
        policy: STARTER_POLICY,
      }),
    );
    expect(plan.problems).toEqual([]);
    // Nothing is created or replaced: each file is reported as already being
    // there, which is a different thing from "there was nothing to report".
    expect(plan.changes.filter((change) => change.action !== "keep")).toEqual([]);
    expect(plan.changes.map((change) => change.path).sort()).toEqual(
      [POLICY_PATH, WORKFLOW_PATH, "package.json"].sort(),
    );
  });

  it("says it is keeping a workflow that is already installed", () => {
    const plan = planInit(input({ workflow: renderWorkflow({ flamaVersion: "0.1.0" }) }));
    const workflow = changeFor(plan, WORKFLOW_PATH);
    expect(workflow?.action).toBe("keep");
    expect(workflow?.desired).toBeUndefined();
  });

  it("asks before replacing a workflow that is not its own", () => {
    const plan = planInit(input({ workflow: "name: theirs\non: push\n" }));
    const workflow = changeFor(plan, WORKFLOW_PATH);
    expect(workflow?.action).toBe("replace");
    expect(workflow?.current).toBe("name: theirs\non: push\n");
  });

  it("never replaces a policy somebody already wrote", () => {
    const theirs = JSON.stringify({ reportOnly: false, allowUncoveredMerge: true }, null, 2);
    const plan = planInit(input({ policy: theirs }));
    const policy = changeFor(plan, POLICY_PATH);
    expect(policy?.action).toBe("keep");
    expect(policy?.desired).toBeUndefined();
    expect(policy?.current).toBe(theirs);
    expect(policy?.reason).toContain("never overwritten");
  });
});

describe("planInit on a repository that is awkward", () => {
  it("records that it could not add a script when there is no package.json", () => {
    const plan = planInit(input({ packageJson: undefined }));
    expect(changeFor(plan, "package.json")).toBeUndefined();
    expect(plan.problems).toHaveLength(1);
    expect(plan.problems[0]?.path).toBe("package.json");
    // The rest still happens: a missing manifest is not a reason to skip the
    // workflow, and it is not a reason to invent a manifest either.
    expect(changeFor(plan, WORKFLOW_PATH)?.action).toBe("create");
  });

  it("leaves a package.json it cannot parse alone instead of rewriting it", () => {
    const plan = planInit(input({ packageJson: "{ not json" }));
    expect(changeFor(plan, "package.json")).toBeUndefined();
    expect(plan.problems[0]?.message).toContain("not valid JSON");
  });

  it("leaves a package.json that is not an object alone", () => {
    const plan = planInit(input({ packageJson: "[]" }));
    expect(changeFor(plan, "package.json")).toBeUndefined();
    expect(plan.problems).toHaveLength(1);
  });

  it("does not add an install-time hook, whatever the scripts already are", () => {
    const plan = planInit(
      input({
        packageJson: JSON.stringify({ scripts: { postinstall: "node setup.js", test: "vitest" } }),
      }),
    );
    const scripts = scriptsOf(plan);
    expect(scripts["postinstall"]).toBe("node setup.js");
    // Exactly one key added, and it is the check script.
    expect(Object.keys(scripts).sort()).toEqual(["postinstall", SCRIPT_NAME, "test"].sort());
  });

  it("replaces a script of the same name, but only as a described change", () => {
    const plan = planInit(
      input({
        packageJson: JSON.stringify({ scripts: { [SCRIPT_NAME]: "npm run upgrade" } }, null, 2),
      }),
    );
    const change = changeFor(plan, "package.json");
    expect(change?.action).toBe("replace");
    expect(change?.current).toContain("npm run upgrade");
    expect(change?.desired).toContain(`"${SCRIPT_NAME}": "flama check --base origin/main"`);
  });
});

describe("which planned changes are destructive", () => {
  /**
   * `destructive` is the only thing `init` asks about, so a wrong flag means
   * either a prompt every time or a silent overwrite.
   */
  it("is false when every file is new", () => {
    const plan = planInit(input());

    expect(plan.changes.length).toBeGreaterThan(0);
    for (const change of plan.changes) {
      expect(change.destructive, change.path).toBe(false);
    }
  });

  it("is false when only a script is added to a manifest", () => {
    const change = changeFor(
      planInit(input({ packageJson: JSON.stringify({ scripts: { test: "vitest" } }, null, 2) })),
      "package.json",
    );

    expect(change?.action).toBe("replace");
    expect(change?.destructive).toBe(false);
  });

  it("is true when a script that already has a value would change", () => {
    const change = changeFor(
      planInit(
        input({
          packageJson: JSON.stringify({ scripts: { [SCRIPT_NAME]: "npm run upgrade" } }, null, 2),
        }),
      ),
      "package.json",
    );

    expect(change?.destructive).toBe(true);
  });

  it("is true for a workflow that is already there", () => {
    const change = changeFor(
      planInit(input({ workflow: "name: theirs\non: push\n" })),
      WORKFLOW_PATH,
    );

    expect(change?.destructive).toBe(true);
  });

  it("is false for a file it is keeping", () => {
    const plan = planInit(input({ policy: STARTER_POLICY }));

    for (const change of plan.changes.filter((entry) => entry.action === "keep")) {
      expect(change.destructive, change.path).toBe(false);
    }
  });
});

describe("the workflow init installs", () => {
  it("is pinned to the version it was asked for", () => {
    const plan = planInit(input({ flamaVersion: "2.3.4" }));
    const desired = changeFor(plan, WORKFLOW_PATH)?.desired ?? "";
    expect(desired).toContain(`FLAMA_VERSION: "2.3.4"`);
    expect(desired).toContain(`npm install --global "@flama-io/cli@$FLAMA_VERSION"`);
    expect(desired).not.toContain("cli@latest");
  });

  it("is a workflow that never runs untrusted code with a token", () => {
    const desired = changeFor(planInit(input()), WORKFLOW_PATH)?.desired ?? "";
    expect(desired).toContain("pull_request:");
    expect(desired).not.toMatch(/^\s*pull_request_target:/m);
    expect(desired).toContain("persist-credentials: false");
  });
});
