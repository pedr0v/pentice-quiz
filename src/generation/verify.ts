import { z } from "zod";
import { findPassage, type PreparedSection, prepareSection } from "../domain/gates.ts";
import { parseExactJson } from "../domain/json-output.ts";
import type { Section } from "../domain/house-rules.ts";
import type { Question } from "../domain/question.ts";
import { OPTION_COUNT } from "../domain/scoring.ts";
import { normalizeText, toLine } from "../domain/text.ts";
import { askWithFallback, type LlmCall, type ParseResult } from "../llm/ask.ts";
import type { LlmClient } from "../llm/client.ts";
import { verifierMessages } from "./prompts.ts";

export type Verifier = { client: LlmClient; models: readonly string[]; timeoutMs: number };

export type Verdict = {
  /**
   * `unclear` means that the decisions agree, but the model names a problem with a correct option.
   * `unavailable` means that no model answered. Only `agrees` lets a new question enter the bank.
   */
  status: "agrees" | "disagrees" | "unclear" | "unavailable";
  reason: string;
  model: string | null;
  calls: LlmCall[];
  isRateLimited: boolean;
};

/**
 * The repair request has no tags around its text, so an error must not repeat a text of the document.
 * The model can copy one into a key.
 */
function describeUnknownKey({ code }: { code?: string }): string | undefined {
  return code === "unrecognized_keys" ? "The object has an unknown key" : undefined;
}

// The app searches each quote in the complete section. The generator writes 3 quotes or fewer for a
// question, so 10 for one option is more than a model needs.
const MAX_QUOTES = 10;

// The model writes the evidence of each option before its decision. An unknown key can take the
// answer back, so it makes the output not valid. `parseExactJson` rejects a key that occurs two times.
const verdictSchema = z.strictObject(
  {
    options: z
      .array(
        z.strictObject(
          {
            index: z
              .int()
              .min(0)
              .max(OPTION_COUNT - 1),
            quotes: z.array(z.string()).max(MAX_QUOTES),
            problem: z.string(),
            correct: z.boolean(),
          },
          { error: describeUnknownKey },
        ),
      )
      .length(OPTION_COUNT)
      .refine(
        (options) => new Set(options.map(({ index }) => index)).size === OPTION_COUNT,
        "Each index must occur one time",
      )
      .transform((options) => options.toSorted((a, b) => a.index - b.index)),
  },
  { error: describeUnknownKey },
);

/** What the eval counts in the outputs. */
export type VerifierFinding = "invalid_quote" | "no_valid_quote" | "unclear_decision";

// A model writes such a text if it has no problem to report. The list has only complete texts: "No
// visitors after 9 PM" is a problem.
const NO_PROBLEM = [
  "",
  "none",
  "null",
  "n/a",
  "na",
  "no problem",
  "no problems",
  "no problem found",
  "there is no problem",
  "no issue",
  "no issues",
  "no contradiction",
];
const namesNoProblem = (problem: string) =>
  NO_PROBLEM.includes(
    normalizeText(problem)
      .replace(/[-"'()[\]{}.!]/g, "")
      .trim(),
  );
const MAX_OPTION_LENGTH = 100;
const MAX_EVIDENCE_LENGTH = 500;

/** The decision of the verifier about one option, next to the stored answer. */
type Decision = {
  text: string;
  isStored: boolean;
  correct: boolean;
  /** Empty if the verifier found no problem. */
  problem: string;
  /** The complete rules around the valid quotes. */
  passages: string[];
  hasInvalidQuote: boolean;
};

const isDifferent = ({ correct, isStored }: Decision) => correct !== isStored;
/** An option with a problem is not correct, so these two values contradict each other. */
const isUnclear = ({ correct, problem }: Decision) => correct && problem !== "";

/** One different decision is enough against the question, also next to a decision that is not clear. */
function statusOf(decisions: readonly Decision[]): "agrees" | "disagrees" | "unclear" {
  if (decisions.some(isDifferent)) return "disagrees";
  return decisions.some(isUnclear) ? "unclear" : "agrees";
}

/** Gate 5: a second agent answers the question from the section alone. */
export async function verifyQuestion(
  verifier: Verifier,
  section: Section,
  question: Pick<Question, "prompt" | "options" | "correctOptionIds">,
): Promise<Verdict> {
  const prepared = prepareSection(section);
  const answer = await askWithFallback({
    ...verifier,
    purpose: "verify",
    messages: verifierMessages(
      section,
      question.prompt,
      question.options.map(({ text }) => text),
    ),
    parse: (output) => parseVerdict(output, prepared, question),
  });
  if (!answer.ok) {
    const { error, calls, isRateLimited } = answer;
    return { status: "unavailable", reason: error, model: null, calls, isRateLimited };
  }

  const against = answer.value.filter((decision) => isDifferent(decision) || isUnclear(decision));
  const explained = against.length === 0 ? answer.value.filter(({ correct }) => correct) : against;
  return {
    status: statusOf(answer.value),
    reason: explained.map(describeDecision).join(" "),
    model: answer.model,
    calls: answer.calls,
    isRateLimited: false,
  };
}

/**
 * A repair request exists to get an output that the app can read. If the output has the right shape, the
 * request cannot turn a decision against the question into a decision for it. Only an agreement thus
 * needs a valid quote. The app reads no decision in an output with a wrong shape, so that output gets a
 * repair request in each case.
 */
function parseVerdict(
  output: string,
  section: PreparedSection,
  { options, correctOptionIds }: Pick<Question, "options" | "correctOptionIds">,
): ParseResult<Decision[]> {
  const parsed = parseExactJson(output, verdictSchema);
  if (!parsed.ok) return parsed;
  const decisions = parsed.value.options.map(({ index, quotes, problem, correct }): Decision => {
    const { id, text } = options[index]!;
    const passages = quotes.map((quote) => findPassage(quote, section));
    return {
      text,
      isStored: correctOptionIds.includes(id),
      correct,
      problem: namesNoProblem(problem) ? "" : problem,
      passages: [...new Set(passages.filter((passage) => passage !== null))],
      hasInvalidQuote: passages.includes(null),
    };
  });

  const correct = decisions.filter((decision) => decision.correct);
  const unproved = correct.filter(({ passages }) => passages.length === 0);
  const findings: VerifierFinding[] = [];
  if (correct.some(({ hasInvalidQuote }) => hasInvalidQuote)) findings.push("invalid_quote");
  if (unproved.length > 0) findings.push("no_valid_quote");
  const status = statusOf(decisions);
  if (status === "unclear") findings.push("unclear_decision");

  if (unproved.length === 0 || status !== "agrees") {
    return { ok: true, value: decisions, findings };
  }
  const indexes = unproved.map((decision) => decisions.indexOf(decision)).join(", ");
  return { ok: false, error: `No valid quote for the correct option ${indexes}`, findings };
}

/** A person reads this text at the desk. A quote can lack a "not", so it shows the complete rule. */
function describeDecision(decision: Decision): string {
  const { correct, problem, passages } = decision;
  const option = `"${toLine(decision.text, MAX_OPTION_LENGTH)}"`;
  const evidence = problem || passages.join(" ") || (correct ? "No valid quote" : "No reason");
  const statement = isUnclear(decision)
    ? `The answer of the verifier for ${option} is not clear. It says that the option is correct, and it names a problem`
    : `The verifier says that ${option} is ${correct ? "correct" : "not correct"}`;
  return `${statement}: ${toLine(evidence, MAX_EVIDENCE_LENGTH).replace(/(?<![.!?…])$/, ".")}`;
}
