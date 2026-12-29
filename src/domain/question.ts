import type { Candidate } from "./candidate.ts";
import { sha256 } from "./hash.ts";
import type { Section } from "./house-rules.ts";
import { canonicalText } from "./numbers.ts";
import { type Random, shuffle } from "./random.ts";
import { riskScore } from "./risk.ts";
import { normalizeText } from "./text.ts";

export const OPTION_IDS = ["a", "b", "c", "d"] as const;
export type OptionId = (typeof OPTION_IDS)[number];
export type Option = { id: OptionId; text: string };

/** A question in the form that the bank stores. */
export type Question = {
  section: string;
  prompt: string;
  options: Option[];
  correctOptionIds: OptionId[];
  quotes: string[];
  risk: number;
  /** Two questions with the same prompt are duplicates. */
  promptKey: string;
  /**
   * Two questions with the same quotes and the same correct answer test the same fact. The key
   * has no section name, because a renamed heading does not make a new fact. It is a hash,
   * because the app compares it but never reads it.
   */
  factKey: string;
};

export type QuestionKeys = Pick<Question, "promptKey" | "factKey">;

/**
 * Shuffles the options, because an LLM often puts the correct option first. The seed must not
 * come from the question: a guest who knows the seed could compute the correct options.
 */
export function toQuestion(candidate: Candidate, section: Section, random: Random): Question {
  const { prompt, quotes } = candidate;
  const shuffled = shuffle(
    candidate.options.map((text, index) => ({ text, correct: candidate.correct.includes(index) })),
    random,
  );
  const options = shuffled.map(({ text }, index) => ({ id: OPTION_IDS[index]!, text }));
  const correctOptions = options.filter((_, index) => shuffled[index]!.correct);

  return {
    section: section.name,
    prompt,
    options,
    correctOptionIds: correctOptions.map(({ id }) => id),
    quotes,
    risk: riskScore([prompt, ...quotes].join("\n")),
    promptKey: normalizeText(prompt),
    factKey: sha256(
      JSON.stringify([
        quotes.map(normalizeText).toSorted(),
        correctOptions.map(({ text }) => canonicalText(text)).toSorted(),
      ]),
    ),
  };
}
