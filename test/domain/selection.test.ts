import { describe, expect, test } from "vitest";
import { seededRandom } from "../../src/domain/random.ts";
import { type Selectable, SELECTION_STRATEGIES } from "../../src/domain/selection.ts";

const pool = (perSection: number[]) =>
  perSection.flatMap((count, sectionOrder) =>
    Array.from({ length: count }, (_, index) => ({
      id: sectionOrder * 10 + index,
      sectionOrder,
      risk: 0,
      missRate: 0,
    })),
  );

describe("by_section", () => {
  const select = SELECTION_STRATEGIES.by_section;

  test("takes one question per section if there are enough sections", () => {
    const selected = select(pool([3, 3, 3, 3, 3, 3, 3, 3]), 6, seededRandom("x"));
    expect(new Set(selected.map(({ sectionOrder }) => sectionOrder)).size).toBe(6);
  });

  test("takes a second question only after each section has one", () => {
    const selected = select(pool([5, 1, 1, 1]), 6, seededRandom("x"));
    const sections = selected.map(({ sectionOrder }) => sectionOrder);
    expect(sections).toEqual([0, 0, 0, 1, 2, 3]);
  });

  test("the same seed gives the same quiz, and another seed gives another quiz", () => {
    const quiz = (seed: string) => select(pool([4, 4, 4, 4, 4]), 5, seededRandom(seed));
    expect(quiz("one")).toEqual(quiz("one"));
    expect(quiz("one")).not.toEqual(quiz("two"));
  });

  test("returns the complete pool if the pool is smaller than the length", () => {
    expect(select(pool([1, 1, 1, 1, 1]), 6, seededRandom("x"))).toHaveLength(5);
  });
});

describe("by_risk and by_past_mistakes", () => {
  // 8 questions in 4 sections. The measure of each question is its ID.
  const measured = (key: "risk" | "missRate"): Selectable[] =>
    pool([2, 2, 2, 2]).map((question, index) => ({ ...question, id: index, [key]: index / 10 }));

  test.each([
    ["by_risk", "risk"],
    ["by_past_mistakes", "missRate"],
  ] as const)("%s takes the highest %s, and the highest one comes last", (strategy, key) => {
    const selected = SELECTION_STRATEGIES[strategy](measured(key), 5, seededRandom("x"));
    expect(selected.map(({ id }) => id)).toEqual([3, 4, 5, 6, 7]);
  });

  test("by_past_mistakes falls back to by_section without a mistake", () => {
    const questions = pool([3, 3, 3, 3, 3]);
    expect(SELECTION_STRATEGIES.by_past_mistakes(questions, 5, seededRandom("x"))).toEqual(
      SELECTION_STRATEGIES.by_section(questions, 5, seededRandom("x")),
    );
  });

  test.each(["by_section", "by_risk", "by_past_mistakes"] as const)(
    "%s gives the same quiz for the same seed",
    (strategy) => {
      const questions = pool([3, 3, 3, 3, 3]).map((question, index) => ({
        ...question,
        risk: index % 2,
        missRate: index % 2,
      }));
      const quiz = (seed: string) =>
        SELECTION_STRATEGIES[strategy](questions, 5, seededRandom(seed)).map(({ id }) => id);
      expect(quiz("one")).toEqual(quiz("one"));
      expect(
        new Set(["one", "two", "three", "four"].map((seed) => quiz(seed).join())).size,
      ).toBeGreaterThan(1);
    },
  );
});
