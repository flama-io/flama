/**
 * The second layer: a model reads what the checks left open.
 *
 * It only ever answers a question that nothing else could. Two reviews are made
 * independently, and both have to say "safe"; a model that is unsure, fails or
 * contradicts itself leaves the question as it was.
 */

import type { CheckContext } from "../core/checks.js";
import type { ModelReview } from "../types.js";
import { gatherMaterial } from "./material.js";
import { renderPrompt } from "./prompt.js";

export interface Answer {
  /** `none` when the model gave no usable answer. */
  readonly verdict: "safe" | "breaks" | "unsure" | "none";
  readonly reason: string;
}

/** A model to ask: the user's own key today, a hosted service later. */
export interface Reviewer {
  readonly model: string;
  readonly ask: (prompt: string) => Promise<Answer>;
}

export async function reviewChange(
  context: CheckContext,
  { model, ask }: Reviewer,
  announce: (line: string) => void,
): Promise<ModelReview> {
  const { name } = context.change;
  if (process.env["FLAMA_OFFLINE"] !== undefined) {
    return { model, verdict: "none", reasons: ["FLAMA_OFFLINE is set"] };
  }
  try {
    const gathered = await gatherMaterial(context);
    if (!gathered.ok) return { model, verdict: "none", reasons: [gathered.reason] };
    const { material } = gathered;
    const files = material.project.map(({ path }) => path);
    announce(
      `${name}: asking ${model}, which is sent its diff and ${
        files.length === 0 ? "none of your files" : `the parts that use it of ${files.join(", ")}`
      }`,
    );
    const answers = await Promise.all([ask(renderPrompt(material)), ask(renderPrompt(material))]);
    return { model, ...combine(answers) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { model, verdict: "none", reasons: [`the review could not be made: ${message}`] };
  }
}

/** The most worried answer counts. */
export function combine(answers: readonly Answer[]): Pick<ModelReview, "verdict" | "reasons"> {
  const worst =
    (["breaks", "unsure", "none"] as const).find((verdict) =>
      answers.some((answer) => answer.verdict === verdict),
    ) ?? (answers.length < 2 ? "none" : "safe");
  const reasons = answers.filter(({ verdict }) => verdict === worst).map(({ reason }) => reason);
  return { verdict: worst, reasons: [...new Set(reasons)] };
}
