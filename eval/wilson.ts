/** The value of the normal distribution for 95%. */
const Z = 1.96;

/**
 * The Wilson 95% interval of a rate. 12 of 12 does not prove a rate of 100%: the interval starts at
 * 76%. The simple formula would give 100% to 100% here.
 */
export function wilsonInterval(part: number, total: number): { low: number; high: number } {
  const rate = part / total;
  const weight = Z ** 2 / total;
  const center = rate + weight / 2;
  const margin = Z * Math.sqrt((rate * (1 - rate)) / total + weight / (4 * total));
  // Rounding errors of the computer can give a value a little outside 0 to 1.
  return {
    low: Math.max(0, (center - margin) / (1 + weight)),
    high: Math.min(1, (center + margin) / (1 + weight)),
  };
}
