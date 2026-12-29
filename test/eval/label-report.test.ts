import { expect, test } from "vitest";
import { formatLabels, labelRates } from "../../eval/label-report.ts";
import { labeledEntry } from "../support/review-entries.ts";

const entries = [
  labeledEntry({ verifier: "accepted", label: "ok" }),
  labeledEntry({ verifier: "accepted", label: "wrong" }),
  labeledEntry({ verifier: "accepted", label: "poor" }),
  labeledEntry({ verifier: "rejected", label: "ok" }),
  labeledEntry({ verifier: "no answer", label: "ok" }),
];
const index = { title: "Pipeline, today", partial: null, seed: "seed", entries };

test("the rates have their counts", () => {
  expect(labelRates(entries)).toEqual([
    { name: "wrong_in_bank", value: 1 / 3, comment: "1/3" },
    { name: "poor_in_bank", value: 1 / 3, comment: "1/3" },
    { name: "rejections_that_were_good", value: 1, comment: "1/1" },
    // One good question is in the bank, and the verifier rejected another one.
    { name: "good_questions_rejected", value: 1 / 2, comment: "1/2" },
  ]);
  expect(labelRates([])).toEqual([]);
});

test("the report says if the disagreements are not confirmed", () => {
  const open = formatLabels(index, entries, { state: "open", file: "a.confirm.txt" });
  expect(open).toContain("NOT CONFIRMED: 1 of 5 entries");
  expect(open).toContain("Fill a.confirm.txt");
  const done = formatLabels(index, entries, { state: "done", changed: 2 });
  expect(done).toContain("The second step changed 2 of 5 entries.");
  expect(done).not.toContain("NOT CONFIRMED");
});

test("a partial run and a group without a question are visible", () => {
  const text = formatLabels({ ...index, partial: "4 of 6 batches." }, [], {
    state: "done",
    changed: 0,
  });
  expect(text).toContain("PARTIAL: 4 of 6 batches.");
  expect(text).toContain("(`wrong_in_bank`) | no data |");
});
