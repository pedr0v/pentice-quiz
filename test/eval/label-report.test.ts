import { expect, test } from "vitest";
import { formatLabels } from "../../eval/label-report.ts";
import { labeledEntry } from "../support/review-entries.ts";

const entries = [
  labeledEntry({ verifier: "accepted", label: "ok" }),
  labeledEntry({ verifier: "accepted", label: "wrong" }),
  labeledEntry({ verifier: "accepted", label: "poor" }),
  labeledEntry({ verifier: "rejected", label: "ok" }),
  labeledEntry({ verifier: "no answer", label: "ok" }),
];
const index = { title: "Pipeline, today", partial: null, seed: "seed", entries };

test("the report says how many entries the second step changed", () => {
  expect(formatLabels(index, entries, 2)).toContain("The second step changed 2 of 5 entries.");
});

test("a partial run and a group without a question are visible", () => {
  const text = formatLabels({ ...index, partial: "4 of 6 batches." }, [], 0);
  expect(text).toContain("PARTIAL: 4 of 6 batches.");
  expect(text).toContain("(`wrong_in_bank`) | no data | no data |");
});
