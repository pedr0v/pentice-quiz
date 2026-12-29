import { banksOf, measureBank, measureVerifier } from "./ablation.ts";
import { confusionMatrix, formatMatrix, matrixRows } from "./confusion.ts";
import { type Evaluation, formatShare } from "./experiment.ts";
import { LABELS, type LabeledEntry, type ReviewIndex } from "./review.ts";
import { annexSectionCount } from "./sets.ts";

/** The second step of the labels. */
export type Confirmation = { state: "open"; file: string } | { state: "done"; changed: number };

/** Markdown blocks, ready for the README. */
export function formatLabels(
  { title, partial }: ReviewIndex,
  entries: readonly LabeledEntry[],
  confirmation: Confirmation,
): string {
  return [
    title,
    ...(partial === null ? [] : [`PARTIAL: ${partial}`]),
    describeConfirmation(entries, confirmation),
    formatAblation(entries),
    formatVerifier(entries),
    formatLabelMatrix(entries),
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

const cell = (evaluations: readonly Evaluation[], name: string) => {
  const evaluation = evaluations.find((item) => item.name === name);
  return evaluation ? formatShare(evaluation) : "no data";
};

function formatAblation(entries: readonly LabeledEntry[]): string {
  const { without, with: withVerifier } = banksOf(entries);
  const banks = [without, withVerifier].map((bank) => measureBank(bank, annexSectionCount));
  type Bank = (typeof banks)[number];
  const rows: [string, (bank: Bank) => string | number][] = [
    ["Questions in the bank", ({ questions }) => questions],
    ["Label `ok`", ({ ok }) => ok],
    ["Label `wrong`", ({ wrong }) => wrong],
    ["Label `poor`", ({ poor }) => poor],
    ["Wrong questions (`wrong_in_bank`)", (bank) => cell(bank.evaluations, "wrong_in_bank")],
    ["Poor questions (`poor_in_bank`)", (bank) => cell(bank.evaluations, "poor_in_bank")],
    [
      "Sections with an `ok` question (`usable_section_coverage`)",
      (bank) => cell(bank.evaluations, "usable_section_coverage"),
    ],
  ];
  return [
    "| Measure | Without the verifier | With the verifier |",
    "|---|---|---|",
    ...rows.map(([label, value]) => `| ${label} | ${banks.map(value).join(" | ")} |`),
  ].join("\n");
}

function formatVerifier(entries: readonly LabeledEntry[]): string {
  const { wrongStopped, goodRejected, noAnswer, evaluations } = measureVerifier(entries);
  const { ok, wrong, poor } = noAnswer;
  const rows: [string, string | number][] = [
    ["Wrong questions that the verifier rejected", wrongStopped],
    ["Good questions that the verifier rejected", goodRejected],
    [
      "Rejections that were good questions (`rejections_that_were_good`)",
      cell(evaluations, "rejections_that_were_good"),
    ],
    [
      "Good questions that were rejected (`good_questions_rejected`)",
      cell(evaluations, "good_questions_rejected"),
    ],
    [
      "Candidates without a verdict, rejected in production",
      `${ok + wrong + poor} (${ok} ok, ${wrong} wrong, ${poor} poor)`,
    ],
  ];
  return [
    "| Work of the verifier | Result |",
    "|---|---|",
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
  ].join("\n");
}

function formatLabelMatrix(entries: readonly LabeledEntry[]): string {
  const cases = entries.map(({ label, verifier }) => ({ class: label, outcome: verifier }));
  return formatMatrix("Label against verdict", matrixRows(confusionMatrix(LABELS, cases)));
}
