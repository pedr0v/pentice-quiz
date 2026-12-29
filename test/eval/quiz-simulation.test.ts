import { expect, test } from "vitest";
import { formatLabels } from "../../eval/label-report.ts";
import { formatQuizRate, wrongQuizRate } from "../../eval/quiz-simulation.ts";
import type { Label, LabeledEntry, Outcome } from "../../eval/review.ts";
import { labeledEntry } from "../support/review-entries.ts";

const inSection = (order: number, label: Label, verifier: Outcome = "accepted"): LabeledEntry =>
  labeledEntry({ label, verifier, section: { name: `Section ${order}`, order, text: "" } });

// Section 0 has two questions, and one is wrong. Sections 1 to 4 have one question each.
const bank = [
  inSection(0, "ok"),
  inSection(0, "wrong"),
  inSection(1, "ok"),
  inSection(2, "ok"),
  inSection(3, "poor"),
  inSection(4, "ok"),
];

test("the rate agrees with the selection that a person can compute", () => {
  // A quiz of 5 takes one question from each section. Section 0 gives the wrong one half the time.
  expect(Math.abs(wrongQuizRate(bank, 5)! - 1 / 2)).toBeLessThan(0.01);
  // A quiz of 6 or 8 takes the complete bank.
  expect(wrongQuizRate(bank, 6)).toBe(1);
  expect(wrongQuizRate(bank, 8)).toBe(1);
});

test("a quiz of 5 from 6 sections leaves out one section", () => {
  // The quiz has no wrong question if the new section is out, and section 0 gives the good one.
  // The new section is out if it is last, or if only a question of section 0 comes after it:
  // 1/7 + 1/7 * 2/6 = 4/21. Half of these quizzes have the good question of section 0.
  const rate = wrongQuizRate([...bank, inSection(5, "wrong")], 5)!;
  expect(Math.abs(rate - (1 - 4 / 21 / 2))).toBeLessThan(0.01);
});

test("a wrong question alone in its section is in each quiz that covers all sections", () => {
  const alone = [...bank.filter(({ label }) => label !== "wrong"), inSection(4, "ok")];
  expect(wrongQuizRate(alone, 5)).toBe(0);
  expect(wrongQuizRate([...alone.slice(1), inSection(0, "wrong")], 5)).toBe(1);
});

test("the same labels give the same rate, and a bank below 5 questions gives no quiz", () => {
  expect(wrongQuizRate(bank, 5)).toBe(wrongQuizRate(bank, 5));
  expect(wrongQuizRate(bank.slice(0, 4), 5)).toBeNull();
  expect(wrongQuizRate(bank.slice(0, 5), 5)).toBe(1);
});

test("the text has the real length of the quiz and no false precision", () => {
  expect(formatQuizRate(bank, 5)).toBe("about 50%");
  expect(formatQuizRate(bank, 6)).toBe("100%");
  expect(formatQuizRate(bank, 8)).toBe("100%, quizzes of 6");
  expect(formatQuizRate(bank.slice(0, 4), 8)).toBe("no quiz");
  // The order of the questions does not change the text.
  expect(formatQuizRate(bank.toReversed(), 5)).toBe("about 50%");
  // 60 good questions of one section and one wrong one: 5 of 61 quizzes have it.
  const large = Array.from({ length: 60 }, () => inSection(0, "ok"));
  expect(formatQuizRate([...large, inSection(0, "wrong")], 5)).toBe("about 10%");
  const larger = [...large, ...large, inSection(0, "wrong")];
  expect(formatQuizRate(larger, 5)).toBe("below 5%");
  const mostlyWrong = [...large.slice(0, 5), ...large.slice(0, 3).map(() => inSection(0, "wrong"))];
  expect(formatQuizRate(mostlyWrong, 5)).toBe("above 95%");
});

test("the report has each building, each length and both banks", () => {
  const entries = [...bank, inSection(5, "wrong", "rejected")];
  const index = { title: "Test", partial: null, seed: "seed", entries };
  const report = formatLabels(index, entries, 0);
  // The same two banks as above: 90% and 50%
  expect(report).toContain("| harbor-lofts, 5 questions | about 90% | about 50% |");
  expect(report).toContain(
    "| harbor-lofts, 8 questions | 100%, quizzes of 7 | 100%, quizzes of 6 |",
  );
  expect(report).toContain("| pine-court, 6 questions | no quiz | no quiz |");
  expect(report).toContain("(`wrong_quiz_rate`), by_section | Without");
});
