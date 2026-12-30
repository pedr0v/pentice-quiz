import { z } from "zod";
import { parseExactJson } from "../domain/json-output.ts";
import type { Section } from "../domain/house-rules.ts";
import type { Question } from "../domain/question.ts";
import { OPTION_COUNT } from "../domain/scoring.ts";
import { askWithFallback, type LlmCall } from "../llm/ask.ts";
import type { LlmClient } from "../llm/client.ts";
import { verifierMessages } from "./prompts.ts";

export type Verifier = { client: LlmClient; models: readonly string[]; timeoutMs: number };

export type Verdict = {
  /** `unavailable` means that no model answered. The question is still rejected (fail closed). */
  status: "agrees" | "disagrees" | "unavailable";
  reason: string;
  model: string | null;
  calls: LlmCall[];
  isRateLimited: boolean;
};

// A second key can take the answer back, so it makes the output not valid.
const verdictSchema = z.strictObject({
  supported: z
    .array(
      z
        .int()
        .min(0)
        .max(OPTION_COUNT - 1),
    )
    // The same options in another order are the same verdict.
    .transform((indices) => [...new Set(indices)].toSorted()),
});

/** Gate 5: a second agent answers the question from the section alone. */
export async function verifyQuestion(
  verifier: Verifier,
  section: Pick<Section, "name" | "text">,
  question: Pick<Question, "prompt" | "options" | "correctOptionIds">,
): Promise<Verdict> {
  const { prompt, options, correctOptionIds } = question;
  const answer = await askWithFallback({
    ...verifier,
    purpose: "verify",
    messages: verifierMessages(
      section,
      prompt,
      options.map(({ text }) => text),
    ),
    parse: (output) => parseExactJson(output, verdictSchema),
  });
  if (!answer.ok) {
    const { error, calls, isRateLimited } = answer;
    return { status: "unavailable", reason: error, model: null, calls, isRateLimited };
  }

  const supported = options.filter((_, index) => answer.value.supported.includes(index));
  const agrees =
    supported.length === correctOptionIds.length &&
    supported.every(({ id }) => correctOptionIds.includes(id));
  const found = supported.map(({ text }) => `"${text}"`).join(", ") || "no option";
  return {
    status: agrees ? "agrees" : "disagrees",
    reason: `The section supports ${found}`,
    model: answer.model,
    calls: answer.calls,
    isRateLimited: false,
  };
}
