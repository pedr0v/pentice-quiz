import { type Random, shuffle } from "./random.ts";

/** A quiz never has fewer questions. A bank below this size is not ready. */
export const MIN_QUIZ_LENGTH = 5;

export type Selectable = {
  id: number;
  sectionOrder: number;
  risk: number;
  /** The share of first attempts that missed the question. It is 0 without enough answers. */
  missRate: number;
};

/** Chooses and orders the questions of an attempt. A later question has a higher weight. */
export type SelectionStrategy = (
  pool: readonly Selectable[],
  length: number,
  random: Random,
) => Selectable[];

/**
 * Coverage: one question from each section first, then a second one, until the quiz is full.
 * The order of the quiz is the order of the document.
 */
const bySection: SelectionStrategy = (pool, length, random) => {
  const usedPerSection = new Map<number, number>();
  const ranked = shuffle(pool, random).map((question) => {
    const round = usedPerSection.get(question.sectionOrder) ?? 0;
    usedPerSection.set(question.sectionOrder, round + 1);
    return { question, round };
  });
  return ranked
    .toSorted((a, b) => a.round - b.round)
    .slice(0, length)
    .map(({ question }) => question)
    .toSorted(byDocumentOrder);
};

/** The questions with the highest risk. The highest risk comes last, with the highest weight. */
const byRisk: SelectionStrategy = highest(({ risk }) => risk);

/** The questions that guests miss most. The highest miss rate comes last. */
const byPastMistakes: SelectionStrategy = (pool, length, random) => {
  const select = pool.some(({ missRate }) => missRate > 0)
    ? highest(({ missRate }) => missRate)
    : bySection;
  return select(pool, length, random);
};

export const SELECTION_STRATEGIES = {
  by_section: bySection,
  by_risk: byRisk,
  by_past_mistakes: byPastMistakes,
};

/** The shuffle decides between questions with the same measure, so the quizzes are different. */
function highest(measure: (question: Selectable) => number): SelectionStrategy {
  return (pool, length, random) =>
    shuffle(pool, random)
      .toSorted((a, b) => measure(b) - measure(a))
      .slice(0, length)
      .toSorted((a, b) => measure(a) - measure(b) || byDocumentOrder(a, b));
}

function byDocumentOrder(a: Selectable, b: Selectable): number {
  return a.sectionOrder - b.sectionOrder || a.id - b.id;
}
