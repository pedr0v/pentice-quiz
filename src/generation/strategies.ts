import type { HouseRules } from "../domain/house-rules.ts";

export type StrategyName = "by_section" | "by_risk" | "by_past_mistakes";

/** The content of one generation call. */
export type GenerationBatch = {
  passages: { section: string; text: string }[];
  questionsPerPassage: number;
};

/** A strategy decides which content the generator receives. */
export type GenerationStrategy = {
  name: StrategyName;
  /** `bank` holds the number of active questions of each section. */
  plan: (rules: HouseRules, bank: ReadonlyMap<string, number>) => GenerationBatch[];
};

const SECTIONS_PER_CALL = 4;
const QUESTIONS_PER_SECTION = 2;
// A document with few sections still needs enough questions for a quiz and a retake.
const MIN_CANDIDATES = 12;

/**
 * Coverage: each section gets the same number of questions. A section that already has them
 * is not in the plan, so a second run asks only for the missing work.
 */
export const generateBySection: GenerationStrategy = {
  name: "by_section",
  plan({ sections }, bank) {
    const questionsPerPassage = Math.max(
      QUESTIONS_PER_SECTION,
      Math.ceil(MIN_CANDIDATES / sections.length),
    );
    const passages = sections
      .filter(({ name }) => (bank.get(name) ?? 0) < questionsPerPassage)
      .map(({ name, text }) => ({ section: name, text }));
    const batches: GenerationBatch[] = [];
    for (let start = 0; start < passages.length; start += SECTIONS_PER_CALL) {
      batches.push({
        passages: passages.slice(start, start + SECTIONS_PER_CALL),
        questionsPerPassage,
      });
    }
    return batches;
  },
};
