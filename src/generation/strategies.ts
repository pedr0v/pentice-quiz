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
  plan: (rules: HouseRules) => GenerationBatch[];
};

const SECTIONS_PER_CALL = 4;
const QUESTIONS_PER_SECTION = 2;
// A document with few sections still needs enough questions for a quiz and a retake.
const MIN_CANDIDATES = 12;

/** Coverage: each section gets the same number of questions. */
export const generateBySection: GenerationStrategy = {
  name: "by_section",
  plan({ sections }) {
    const questionsPerPassage = Math.max(
      QUESTIONS_PER_SECTION,
      Math.ceil(MIN_CANDIDATES / sections.length),
    );
    const batches: GenerationBatch[] = [];
    for (let start = 0; start < sections.length; start += SECTIONS_PER_CALL) {
      const passages = sections
        .slice(start, start + SECTIONS_PER_CALL)
        .map(({ name, text }) => ({ section: name, text }));
      batches.push({ passages, questionsPerPassage });
    }
    return batches;
  },
};
