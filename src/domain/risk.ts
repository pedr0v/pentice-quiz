import type { Passage } from "./passages.ts";

/**
 * What a guest risks when they get the rule wrong. Each entry counts one time.
 * The patterns are generic words, not section names, so they work for any building.
 */
type RiskFactor = { weight: number; pattern: RegExp };
const RISK_FACTORS: RiskFactor[] = [
  // Safety
  { weight: 5, pattern: /\b(fire|emergency|emergencies|alarm|safety)\b/i },
  // The guest loses the stay
  { weight: 5, pattern: /\bends? the stay\b|\bwithout a refund\b|\bevict/i },
  // The guest loses the car, or the city fines the guest
  { weight: 4, pattern: /\b(towed|towing|ticketed|ticket)\b/i },
  // The guest pays
  { weight: 3, pattern: /[$€£]\s?\d|\b(fees?|fines?|fined|charged|deposit)\b/i },
  // The rule forbids something
  { weight: 2, pattern: /\b(not allowed|must not|do not|cannot|never|prohibited|forbidden)\b/i },
];

const findFactors = (text: string) => RISK_FACTORS.filter(({ pattern }) => pattern.test(text));

const sumWeights = (factors: Iterable<RiskFactor>) =>
  [...factors].reduce((total, { weight }) => total + weight, 0);

export function riskScore(text: string): number {
  return sumWeights(findFactors(text));
}

/**
 * The score of each complete rule, with its introductions. Many bullets have the same
 * introduction, so the app reads each introduction one time.
 */
export function passageRisks(passages: readonly Passage[]): number[] {
  const known = new Map<Passage, Set<RiskFactor>>();
  const factorsOf = (passage: Passage): Set<RiskFactor> => {
    const { text, introduction } = passage;
    const factors =
      known.get(passage) ??
      new Set([...findFactors(text), ...(introduction ? factorsOf(introduction) : [])]);
    known.set(passage, factors);
    return factors;
  };
  return passages.map((passage) => sumWeights(factorsOf(passage)));
}
