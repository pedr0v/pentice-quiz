/** The points of a fully correct answer. */
export const POINTS_MAX = 4;
/** Each question weighs 10% more than the previous question. */
export const WEIGHT_GROWTH = 0.1;
/** Each question has a closed list of 4 options. */
export const OPTION_COUNT = 4;

// 0.7 * 4 / 4 is not exact in binary floats. The epsilon keeps a score of exactly 70% a pass.
const EPSILON = 1e-9;

export type Outcome = "correct" | "partial" | "wrong";

export type AnswerScore = { points: number; outcome: Outcome };

/**
 * points = POINTS_MAX * max(0, share of correct options found - share of wrong options selected)
 *
 * The penalty stops a guest who selects every option: that answer scores 0.
 */
export function scoreAnswer(
  correctIds: readonly string[],
  selectedIds: readonly string[],
): AnswerScore {
  const hits = selectedIds.filter((id) => correctIds.includes(id)).length;
  const wrongSelections = selectedIds.length - hits;
  const wrongCount = OPTION_COUNT - correctIds.length;

  const share = hits / correctIds.length - wrongSelections / wrongCount;
  const points = POINTS_MAX * Math.max(0, share);

  return { points, outcome: outcomeOf(points) };
}

function outcomeOf(points: number): Outcome {
  if (points === POINTS_MAX) return "correct";
  return points === 0 ? "wrong" : "partial";
}

/** The weight of a question. The first position is 0, so the first weight is 1.0. */
export function weightAt(position: number, growth: number = WEIGHT_GROWTH): number {
  return (1 + growth) ** position;
}

/** The weighted average of the points, on the scale from 0 to POINTS_MAX. */
export function finalScore(answers: readonly { points: number; weight: number }[]): number {
  let weightedPoints = 0;
  let totalWeight = 0;
  for (const { points, weight } of answers) {
    weightedPoints += weight * points;
    totalWeight += weight;
  }
  return weightedPoints / totalWeight;
}

/** The threshold is a share of the maximum score, for example 0.7. */
export function isPassed(score: number, threshold: number): boolean {
  return score / POINTS_MAX >= threshold - EPSILON;
}

/**
 * The score as a percentage with one decimal.
 * It rounds down, so a failed score of 69.96% never shows as 70%.
 */
export function toPercentage(score: number): number {
  return Math.floor((score / POINTS_MAX) * 1000 + EPSILON) / 10;
}
