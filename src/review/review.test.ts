/** What the answers of a model add up to, and how the API is asked. No model is reached. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { isOpenQuestion, withReview } from "../core/verdict.js";
import type { CheckResult, CheckVerdict, PackageCheckReport } from "../types.js";
import { anthropicReviewer, DEFAULT_REVIEW_MODEL, parseAnswer } from "./anthropic.js";
import { combine, type Answer } from "./review.js";

const say = (verdict: Answer["verdict"], reason: string = verdict): Answer => ({ verdict, reason });

describe("two answers", () => {
  it("are safe only when both are", () => {
    expect(combine([say("safe"), say("safe")])).toEqual({ verdict: "safe", reasons: ["safe"] });
  });

  it.each([
    ["safe", "breaks", "breaks"],
    ["unsure", "safe", "unsure"],
    ["unsure", "breaks", "breaks"],
    ["safe", "none", "none"],
  ] as const)("%s and %s are %s", (one, other, verdict) => {
    expect(combine([say(one), say(other)])).toEqual({ verdict, reasons: [verdict] });
  });

  it("are both needed", () => {
    expect(combine([say("safe")]).verdict).toBe("none");
    expect(combine([]).verdict).toBe("none");
  });
});

describe("the verdict", () => {
  const open: CheckVerdict = { verdict: "inconclusive", decision: "review", reasons: ["no tests"] };
  const entry = (verdict: CheckVerdict, ...checks: Partial<CheckResult>[]): PackageCheckReport =>
    ({ verdict, checks }) as unknown as PackageCheckReport;

  it("becomes a merge on safe, and nothing else changes it", () => {
    const review = { model: "m", reasons: ["why"] };
    expect(withReview(open, { ...review, verdict: "safe" })).toEqual({
      verdict: "reviewed",
      decision: "merge",
      reasons: ["m: why", "no tests"],
    });
    for (const verdict of ["breaks", "unsure", "none"] as const) {
      expect(withReview(open, { ...review, verdict })).toMatchObject({
        verdict: "inconclusive",
        decision: "review",
      });
    }
  });

  it("is only open when no check refused", () => {
    const unknown = { status: "unknown", category: "reachability" } as const;
    expect(isOpenQuestion(entry(open, unknown))).toBe(true);
    expect(isOpenQuestion(entry({ ...open, decision: "merge" }, unknown))).toBe(false);
    expect(isOpenQuestion(entry({ ...open, verdict: "breaking" }))).toBe(false);
    expect(isOpenQuestion(entry(open, { status: "fail", category: "install-scripts" }))).toBe(
      false,
    );
    expect(isOpenQuestion(entry(open, { status: "unknown", category: "install-scripts" }))).toBe(
      false,
    );
    expect(isOpenQuestion({ ...entry(open), notInstallable: "other machine" })).toBe(false);
  });
});

describe("the request", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** An API that gives one answer; returns what it was asked. */
  async function ask(status: number, body: object) {
    const seen: { headers: unknown; body: Record<string, unknown> }[] = [];
    server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk: Buffer) => (text += chunk.toString()));
      request.on("end", () => {
        seen.push({ headers: request.headers, body: JSON.parse(text) as Record<string, unknown> });
        response.writeHead(status, {
          "content-type": "application/json",
          "x-should-retry": "false",
        });
        response.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const baseURL = `http://127.0.0.1:${String(port)}`;
    const answer = await anthropicReviewer(undefined, { apiKey: "test-key", baseURL }).ask(
      "the prompt",
    );
    return { answer, seen };
  }
  const reply = (text: string, stop_reason = "end_turn"): object => ({
    type: "message",
    role: "assistant",
    content: [
      { type: "thinking", thinking: "", signature: "x" },
      { type: "text", text },
    ],
    stop_reason,
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  it("asks the default model for JSON and reads its answer", async () => {
    const { answer, seen } = await ask(200, reply('{"reason":"fine","verdict":"safe"}'));
    expect(answer).toEqual({ verdict: "safe", reason: "fine" });
    expect(JSON.stringify(seen[0]?.headers)).toContain("test-key");
    expect(seen[0]?.body).toMatchObject({
      model: DEFAULT_REVIEW_MODEL,
      output_config: { effort: "medium", format: { type: "json_schema" } },
      messages: [{ role: "user", content: "the prompt" }],
    });
  });

  it.each(["refusal", "max_tokens", "schema_enforcement_failed"])(
    "takes no answer that stopped with %s, even when it reads safe",
    async (stop) => {
      const { answer } = await ask(200, reply('{"reason":"fine","verdict":"safe"}', stop));
      expect(answer.verdict).toBe("none");
      expect(answer.reason).toContain(stop);
    },
  );

  it.each([
    [401, "the API key was not accepted"],
    [404, `there is no model ${DEFAULT_REVIEW_MODEL}`],
    [429, "the API's rate limit was reached"],
  ])("explains status %i", async (status, reason) => {
    const error = { type: "error", error: { type: "x", message: "y" } };
    expect((await ask(status, error)).answer).toEqual({ verdict: "none", reason });
  });

  it.each(["", "safe", "{}", '{"verdict":"yes","reason":"x"}', '{"verdict":"safe"}', "null"])(
    "does not read %j as an answer",
    (text) => {
      expect(parseAnswer(text).verdict).toBe("none");
    },
  );
});
