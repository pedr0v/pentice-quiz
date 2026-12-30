import { z } from "zod";
import { groundQuotes } from "../domain/gates.ts";
import { parseExactJson } from "../domain/json-output.ts";
import type { Section } from "../domain/house-rules.ts";
import type { Question } from "../domain/question.ts";
import { OPTION_COUNT } from "../domain/scoring.ts";
import { toLine } from "../domain/text.ts";
import { askWithFallback, type LlmCall, type ParseResult } from "../llm/ask.ts";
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

// The model writes the evidence of each option before its decision. An unknown key can take the
// answer back, so it makes the output not valid. `parseExactJson` rejects a key that occurs two times.
const verdictSchema = z.strictObject({
  options: z
    .array(
      z.strictObject({
        index: z
          .int()
          .min(0)
          .max(OPTION_COUNT - 1),
        quotes: z.array(z.string()),
        problem: z.string(),
        correct: z.boolean(),
      }),
    )
    .length(OPTION_COUNT)
    .refine(
      (options) => new Set(options.map(({ index }) => index)).size === OPTION_COUNT,
      "Each index must occur one time",
    )
    .transform((options) => options.toSorted((a, b) => a.index - b.index)),
});
type Decision = z.infer<typeof verdictSchema>["options"][number];

/** The eval counts the outputs with this error. */
export const QUOTE_ERROR = "No valid quote for a correct option";
const MAX_OPTION_LENGTH = 100;
const MAX_EVIDENCE_LENGTH = 200;

/** Gate 5: a second agent answers the question from the section alone. */
export async function verifyQuestion(
  verifier: Verifier,
  section: Section,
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
    parse: (output) => parseVerdict(output, section),
  });
  if (!answer.ok) {
    const { error, calls, isRateLimited } = answer;
    return { status: "unavailable", reason: error, model: null, calls, isRateLimited };
  }

  const decisions = answer.value.map((decision, index) => {
    const { id, text } = options[index]!;
    return { ...decision, text, isStored: correctOptionIds.includes(id) };
  });
  const differences = decisions.filter(({ correct, isStored }) => correct !== isStored);
  const agrees = differences.length === 0;
  const explained = agrees ? decisions.filter(({ correct }) => correct) : differences;
  return {
    status: agrees ? "agrees" : "disagrees",
    reason: explained.map(describeDecision).join(" "),
    model: answer.model,
    calls: answer.calls,
    isRateLimited: false,
  };
}

/** The verifier is not trusted either: a quote of a correct option must pass gate 2. */
function parseVerdict(output: string, section: Section): ParseResult<Decision[]> {
  const parsed = parseExactJson(output, verdictSchema);
  if (!parsed.ok) return parsed;
  const { options } = parsed.value;
  for (const { index, quotes, correct } of options) {
    if (!correct) continue;
    const grounding = groundQuotes(quotes, section);
    if (quotes.length > 0 && grounding.ok) continue;
    const reason = grounding.ok ? "The list of quotes is empty" : grounding.reason;
    return {
      ok: false,
      error: `${QUOTE_ERROR}. Option ${index}: ${toLine(reason, MAX_EVIDENCE_LENGTH)}`,
    };
  }
  return { ok: true, value: options };
}

/** A person reads this text at the desk. */
function describeDecision({ text, quotes, problem, correct }: Decision & { text: string }): string {
  const verdict = correct ? "correct" : "not correct";
  // A model can leave the evidence of a wrong option empty.
  const evidence = correct ? quotes.join(" ") : problem || quotes.join(" ") || "No reason";
  return (
    `The verifier says that "${toLine(text, MAX_OPTION_LENGTH)}" is ${verdict}: ` +
    toLine(evidence, MAX_EVIDENCE_LENGTH).replace(/(?<![.!?…])$/, ".")
  );
}
