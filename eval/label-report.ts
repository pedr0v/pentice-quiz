import { type Evaluation, formatShare, share } from "./experiment.ts";
import type { Label, LabeledEntry, Outcome, ReviewIndex } from "./review.ts";

/** The second step of the labels. */
export type Confirmation = { state: "open"; file: string } | { state: "done"; changed: number };

/** A good question has the label `ok`. */
export function labelRates(entries: readonly LabeledEntry[]): Evaluation[] {
  const count = (verifier: Outcome, label?: Label) =>
    entries.filter(
      (entry) => entry.verifier === verifier && (label === undefined || entry.label === label),
    ).length;
  const goodRejected = count("rejected", "ok");
  const good = count("accepted", "ok") + goodRejected;
  return [
    ...share("wrong_in_bank", count("accepted", "wrong"), count("accepted")),
    ...share("poor_in_bank", count("accepted", "poor"), count("accepted")),
    ...share("rejections_that_were_good", goodRejected, count("rejected")),
    ...share("good_questions_rejected", goodRejected, good),
  ];
}

/** Markdown blocks, ready for the README. */
export function formatLabels(
  { title, partial }: ReviewIndex,
  entries: readonly LabeledEntry[],
  confirmation: Confirmation,
): string {
  const rates = labelRates(entries);
  const row = (text: string, name: string) => {
    const rate = rates.find((item) => item.name === name);
    return `| ${text} (\`${name}\`) | ${rate ? formatShare(rate) : "no data"} |`;
  };
  return [
    title,
    ...(partial === null ? [] : [`PARTIAL: ${partial}`]),
    describeConfirmation(entries, confirmation),
    [
      "| Measure of the labeled questions | Result |",
      "|---|---|",
      row("Accepted questions that are wrong", "wrong_in_bank"),
      row("Accepted questions that are poor", "poor_in_bank"),
      row("Verifier rejections that were good questions", "rejections_that_were_good"),
      row("Good questions that the verifier rejected", "good_questions_rejected"),
    ].join("\n"),
  ].join("\n\n");
}

function describeConfirmation(entries: readonly LabeledEntry[], confirmation: Confirmation) {
  if (confirmation.state === "done") {
    return `The second step changed ${confirmation.changed} of ${entries.length} entries.`;
  }
  const open = entries.filter(({ label }) => label === "wrong").length;
  return (
    `NOT CONFIRMED: ${open} of ${entries.length} entries have an answer that is not the stored ` +
    `answer. Fill ${confirmation.file}, and run the same command again.`
  );
}
