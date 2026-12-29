import { expect, test } from "vitest";
import { banksOf, measureBank, measureVerifier } from "../../eval/ablation.ts";
import { formatLabels } from "../../eval/label-report.ts";
import type { Label, LabeledEntry, Outcome } from "../../eval/review.ts";
import { labeledEntry } from "../support/review-entries.ts";

const inSection = (name: string, verifier: Outcome, label: Label): LabeledEntry =>
  labeledEntry({ verifier, label, section: { name, order: 0, text: "" } });

// 10 candidates: 5 accepted, 3 rejected and 2 without a verdict.
const entries = [
  inSection("Pool", "accepted", "ok"),
  inSection("Pool", "accepted", "ok"),
  inSection("Cars", "accepted", "ok"),
  inSection("Cars", "accepted", "wrong"),
  inSection("Pets", "accepted", "poor"),
  inSection("Pets", "rejected", "wrong"),
  inSection("Pets", "rejected", "wrong"),
  inSection("Money", "rejected", "ok"),
  { ...inSection("Pool", "no answer", "ok"), building: "pine-court" as const },
  inSection("Money", "no answer", "wrong"),
];

test("both banks of the ablation agree with a count by hand", () => {
  const { without, with: withVerifier } = banksOf(entries);
  expect(measureBank(without, 8)).toEqual({
    questions: 10,
    ok: 5,
    wrong: 4,
    poor: 1,
    evaluations: [
      { name: "wrong_in_bank", value: 0.4, comment: "4/10" },
      { name: "poor_in_bank", value: 0.1, comment: "1/10" },
      // Pool, Cars and Money of one building, and Pool of the other one
      { name: "usable_section_coverage", value: 0.5, comment: "4/8" },
    ],
  });
  expect(measureBank(withVerifier, 8)).toEqual({
    questions: 5,
    ok: 3,
    wrong: 1,
    poor: 1,
    evaluations: [
      { name: "wrong_in_bank", value: 0.2, comment: "1/5" },
      { name: "poor_in_bank", value: 0.2, comment: "1/5" },
      { name: "usable_section_coverage", value: 0.25, comment: "2/8" },
    ],
  });
});

test("the work of the verifier has its gain, its cost and the missing verdicts", () => {
  expect(measureVerifier(entries)).toEqual({
    wrongStopped: 2,
    goodRejected: 1,
    noAnswer: { ok: 1, wrong: 1, poor: 0 },
    evaluations: [
      { name: "rejections_that_were_good", value: 1 / 3, comment: "1/3" },
      // 3 good questions are in the bank, and the verifier rejected one more.
      { name: "good_questions_rejected", value: 1 / 4, comment: "1/4" },
    ],
  });
  expect(measureVerifier([]).evaluations).toEqual([]);
});

test("the matrix has each label against each verdict", () => {
  const index = { title: "Pipeline, today", partial: null, seed: "seed", entries };
  expect(formatLabels(index, entries, { state: "done", changed: 0 })).toContain(
    [
      "| Label against verdict | Accepted | Rejected | No answer |",
      "|---|---|---|---|",
      "| ok | 3 | 1 | 1 |",
      "| wrong | 1 | 2 | 1 |",
      "| poor | 1 | 0 | 0 |",
    ].join("\n"),
  );
});

test("the report has both banks side by side", () => {
  const index = { title: "Pipeline, today", partial: null, seed: "seed", entries };
  const report = formatLabels(index, entries, { state: "done", changed: 0 });
  // The two annex files have 20 sections.
  expect(report).toContain(
    [
      "| Measure | Without the verifier | With the verifier |",
      "|---|---|---|",
      "| Questions in the bank | 10 | 5 |",
      "| Label `ok` | 5 | 3 |",
      "| Label `wrong` | 4 | 1 |",
      "| Label `poor` | 1 | 1 |",
      "| Wrong questions (`wrong_in_bank`) | 40% (4/10) | 20% (1/5) |",
      "| Poor questions (`poor_in_bank`) | 10% (1/10) | 20% (1/5) |",
      "| Sections with an `ok` question (`usable_section_coverage`) | 20% (4/20) | 10% (2/20) |",
    ].join("\n"),
  );
  expect(report).toContain(
    [
      "| Wrong questions that the verifier rejected | 2 |",
      "| Good questions that the verifier rejected | 1 |",
      "| Rejections that were good questions (`rejections_that_were_good`) | 33% (1/3) |",
      "| Good questions that were rejected (`good_questions_rejected`) | 25% (1/4) |",
      "| Candidates without a verdict, rejected in production | 2 (1 ok, 1 wrong, 0 poor) |",
    ].join("\n"),
  );
});
