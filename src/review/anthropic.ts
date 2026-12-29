/**
 * Asks a Claude model for a review, with the user's own key.
 *
 * The SDK finds the credentials the way it does everywhere else, first of all in
 * `ANTHROPIC_API_KEY`. Flama neither reads nor stores them.
 */

import type Anthropic from "@anthropic-ai/sdk";

import { ANSWER_SCHEMA, INSTRUCTIONS } from "./prompt.js";
import type { Answer, Reviewer } from "./review.js";

/** The model that the published measurements were made with. */
export const DEFAULT_REVIEW_MODEL = "claude-sonnet-5-6";
const TIMEOUT_MS = 180_000;

export function anthropicReviewer(
  model: string = DEFAULT_REVIEW_MODEL,
  options: { readonly apiKey?: string; readonly baseURL?: string } = {},
): Reviewer {
  let connected: Promise<{ sdk: typeof Anthropic; client: Anthropic }> | undefined;
  // Loaded on first use: a run without a review does not pay for it.
  const connect = async (): Promise<{ sdk: typeof Anthropic; client: Anthropic }> => {
    const { default: sdk } = await import("@anthropic-ai/sdk");
    return { sdk, client: new sdk({ ...options, timeout: TIMEOUT_MS }) };
  };
  return {
    model,
    async ask(prompt): Promise<Answer> {
      const { sdk, client } = await (connected ??= connect());
      try {
        const reply = await client.messages.create({
          model,
          max_tokens: 16_000,
          system: INSTRUCTIONS,
          thinking: { type: "adaptive" },
          output_config: {
            effort: "medium",
            format: { type: "json_schema", schema: ANSWER_SCHEMA },
          },
          messages: [{ role: "user", content: prompt }],
        });
        // A refusal is not passed on to another model: none was measured.
        if (reply.stop_reason !== "end_turn") {
          return failed(`${model} gave no answer (${String(reply.stop_reason)})`);
        }
        return parseAnswer(
          reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).at(-1) ??
            "",
        );
      } catch (error) {
        return failed(explain(error, sdk, model));
      }
    },
  };
}

const failed = (reason: string): Answer => ({ verdict: "none", reason });

/** Whatever is not exactly an answer is none. */
export function parseAnswer(text: string): Answer {
  try {
    const { verdict, reason } = JSON.parse(text) as Record<string, unknown>;
    if (
      (verdict === "safe" || verdict === "breaks" || verdict === "unsure") &&
      typeof reason === "string"
    ) {
      return { verdict, reason };
    }
  } catch {
    // Falls through: not JSON.
  }
  return failed("the model's answer could not be read");
}

function explain(error: unknown, sdk: typeof Anthropic, model: string): string {
  if (error instanceof sdk.AuthenticationError) return "the API key was not accepted";
  if (error instanceof sdk.PermissionDeniedError) return `the API key may not use ${model}`;
  if (error instanceof sdk.NotFoundError) return `there is no model ${model}`;
  if (error instanceof sdk.RateLimitError) return "the API's rate limit was reached";
  if (error instanceof sdk.APIConnectionError) return "the API could not be reached";
  if (error instanceof sdk.APIError) return `the API answered with an error: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
