import { describe, expect, test } from "vitest";
import { seededRandom } from "../../src/domain/random.ts";
import { selectBySection } from "../../src/domain/selection.ts";

const pool = (perSection: number[]) =>
  perSection.flatMap((count, sectionOrder) =>
    Array.from({ length: count }, (_, index) => ({
      id: sectionOrder * 10 + index,
      sectionOrder,
      risk: 0,
    })),
  );

describe("selectBySection", () => {
  test("takes one question per section if there are enough sections", () => {
    const selected = selectBySection(pool([3, 3, 3, 3, 3, 3, 3, 3]), 6, seededRandom("x"));
    expect(new Set(selected.map(({ sectionOrder }) => sectionOrder)).size).toBe(6);
  });

  test("takes a second question only after each section has one", () => {
    const selected = selectBySection(pool([5, 1, 1, 1]), 6, seededRandom("x"));
    const sections = selected.map(({ sectionOrder }) => sectionOrder);
    expect(sections).toEqual([0, 0, 0, 1, 2, 3]);
  });

  test("the same seed gives the same quiz, and another seed gives another quiz", () => {
    const select = (seed: string) => selectBySection(pool([4, 4, 4, 4, 4]), 5, seededRandom(seed));
    expect(select("one")).toEqual(select("one"));
    expect(select("one")).not.toEqual(select("two"));
  });

  test("returns the complete pool if the pool is smaller than the length", () => {
    expect(selectBySection(pool([1, 1, 1, 1, 1]), 6, seededRandom("x"))).toHaveLength(5);
  });
});
