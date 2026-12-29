import { expect, test } from "vitest";
import { wilsonInterval } from "../../eval/wilson.ts";

test("12 of 12 has a lower limit of 76%", () => {
  // For a rate of 100%, the lower limit is n / (n + 1.96^2) = 12 / 15.8416.
  expect(wilsonInterval(12, 12).low).toBeCloseTo(0.7575, 4);
  expect(wilsonInterval(12, 12).high).toBeCloseTo(1, 10);
  // 0 of 12 is the mirror image.
  expect(wilsonInterval(0, 12).low).toBeCloseTo(0, 10);
  expect(wilsonInterval(0, 12).high).toBeCloseTo(0.2425, 4);
});

test("5 of 10 is symmetric around 50%", () => {
  // (1.96 * sqrt(0.025 + 0.09604 / 10)) / 1.38416 = 0.2634
  const { low, high } = wilsonInterval(5, 10);
  expect(low).toBeCloseTo(0.2366, 4);
  expect(high).toBeCloseTo(0.7634, 4);
});

test("more cases give a smaller interval", () => {
  // (0.8 + 0.0192 - 1.96 * sqrt(0.0016 + 0.000096)) / 1.0384 = 0.7112
  expect(wilsonInterval(80, 100).low).toBeCloseTo(0.7112, 3);
});
