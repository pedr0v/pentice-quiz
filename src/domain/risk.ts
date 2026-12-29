/**
 * What a guest risks when they get the rule wrong. Each entry counts one time.
 * The patterns are generic words, not section names, so they work for any building.
 */
const RISK_FACTORS: { weight: number; pattern: RegExp }[] = [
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

export function riskScore(text: string): number {
  return RISK_FACTORS.reduce(
    (total, { weight, pattern }) => total + (pattern.test(text) ? weight : 0),
    0,
  );
}
