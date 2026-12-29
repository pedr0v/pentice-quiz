import { type Random, shuffle } from "./random.ts";

export type Selectable = { id: number; sectionOrder: number; risk: number };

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
export const selectBySection: SelectionStrategy = (pool, length, random) => {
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
    .toSorted((a, b) => a.sectionOrder - b.sectionOrder || a.id - b.id);
};
