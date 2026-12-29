import { describe, expect, test } from "vitest";
import {
  finalScore,
  isPassed,
  POINTS_MAX,
  scoreAnswer,
  toPercentage,
  weightAt,
} from "../../src/domain/scoring.ts";

const ALL = ["a", "b", "c", "d"];

const withWeights = (points: number[]) =>
  points.map((value, position) => ({ points: value, weight: weightAt(position) }));

describe("scoreAnswer", () => {
  test("a single-answer question gives 4 or 0", () => {
    expect(scoreAnswer(["b"], ["b"])).toEqual({ points: 4, outcome: "correct" });
    expect(scoreAnswer(["b"], ["c"])).toEqual({ points: 0, outcome: "wrong" });
  });

  test.each([
    // correct options, selected options, points, outcome
    [["a", "b"], ["a", "b"], 4, "correct"],
    [["a", "b"], ["b", "a"], 4, "correct"],
    [["a", "b"], ["a"], 2, "partial"], // 1/2
    [["a", "b"], ["a", "b", "c"], 2, "partial"], // 2/2 - 1/2
    [["a", "b"], ["a", "c"], 0, "wrong"], // 1/2 - 1/2
    [["a", "b"], ["c", "d"], 0, "wrong"],
    [["a", "b", "c"], ["a", "b", "c"], 4, "correct"],
    [["a", "b", "c"], ["a"], 4 / 3, "partial"], // 1/3
    [["a", "b", "c"], ["a", "b"], 8 / 3, "partial"], // 2/3
    [["a", "b", "c"], ["a", "b", "d"], 0, "wrong"], // 2/3 - 1/1
  ] as const)("correct %j, selected %j gives %d points", (correct, selected, points, outcome) => {
    const score = scoreAnswer(correct, selected);
    expect(score.points).toBeCloseTo(points, 10);
    expect(score.outcome).toBe(outcome);
  });

  test.each([[["a"]], [["a", "b"]], [["a", "b", "c"]]])(
    "the selection of all options scores 0 when %j is correct",
    (correct) => {
      expect(scoreAnswer(correct, ALL)).toEqual({ points: 0, outcome: "wrong" });
    },
  );
});

// The brief gives "partial credit" and no penalty. Its literal reading is the share of correct
// options found. These two cases show the difference to the formula of the app.
describe("a mix of right and wrong selections", () => {
  const literalPoints = (hits: number, correctCount: number) => (POINTS_MAX * hits) / correctCount;

  test("2 correct options, 1 right and 1 wrong selected: 0 points, and 2 in the literal reading", () => {
    expect(scoreAnswer(["a", "b"], ["a", "c"])).toEqual({ points: 0, outcome: "wrong" });
    expect(literalPoints(1, 2)).toBe(2);
  });

  test("3 correct options, 2 right and 1 wrong selected: 0 points, and 2.67 in the literal reading", () => {
    expect(scoreAnswer(["a", "b", "c"], ["a", "b", "d"])).toEqual({ points: 0, outcome: "wrong" });
    expect(literalPoints(2, 3)).toBeCloseTo(2.67, 2);
  });

  test("the literal reading gives full points to a guest who selects each option", () => {
    expect(literalPoints(2, 2)).toBe(POINTS_MAX);
    expect(scoreAnswer(["a", "b"], ALL).points).toBe(0);
  });
});

describe("weightAt", () => {
  test("the weights start at 1.0 and grow 10% per question", () => {
    const expected = [1, 1.1, 1.21, 1.331, 1.4641, 1.61051, 1.771561, 1.9487171];
    expected.forEach((weight, position) => expect(weightAt(position)).toBeCloseTo(weight, 10));
  });
});

describe("finalScore", () => {
  test("5 questions, computed by hand", () => {
    // Weights 1, 1.1, 1.21, 1.331, 1.4641: the sum is 6.1051.
    // 4*1 + 0*1.1 + 2*1.21 + 4*1.331 + 4*1.4641 = 17.6004
    expect(finalScore(withWeights([4, 0, 2, 4, 4]))).toBeCloseTo(17.6004 / 6.1051, 10);
  });

  test("8 questions, computed by hand", () => {
    // The sum of the 8 weights is 11.4358881.
    // Only the last question is wrong: 4 * (11.4358881 - 1.9487171) = 37.948684
    expect(finalScore(withWeights([4, 4, 4, 4, 4, 4, 4, 0]))).toBeCloseTo(
      37.948684 / 11.4358881,
      10,
    );
  });

  test("a late mistake costs more than an early mistake", () => {
    expect(finalScore(withWeights([0, 4, 4, 4, 4]))).toBeGreaterThan(
      finalScore(withWeights([4, 4, 4, 4, 0])),
    );
  });

  test("the bounds are 0 and POINTS_MAX", () => {
    expect(finalScore(withWeights([0, 0, 0, 0, 0]))).toBe(0);
    expect(finalScore(withWeights([4, 4, 4, 4, 4]))).toBeCloseTo(POINTS_MAX, 10);
  });
});

describe("isPassed", () => {
  test("a score of exactly 70% passes, in spite of float noise", () => {
    expect(isPassed(2.8, 0.7)).toBe(true);
    expect(isPassed(2.8 - 1e-12, 0.7)).toBe(true);
  });

  test("a score below 70% fails", () => {
    expect(isPassed(2.799, 0.7)).toBe(false);
  });

  test("the caller can set another threshold", () => {
    expect(isPassed(3, 0.8)).toBe(false);
    expect(isPassed(3.2, 0.8)).toBe(true);
  });
});

test("toPercentage gives one decimal and rounds down", () => {
  expect(toPercentage(2.8)).toBe(70);
  expect(toPercentage(4)).toBe(100);
  expect(toPercentage(17.6004 / 6.1051)).toBe(72); // 72.07%
  expect(toPercentage(2.7984)).toBe(69.9); // 69.96% is not a pass
});
