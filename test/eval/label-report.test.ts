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
  expect(text).toContain("(`wrong_in_bank`) | no data | no data |");
});
