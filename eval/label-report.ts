import { banksOf, measureBank, measureVerifier } from "./ablation.ts";
import { confusionMatrix, formatMatrix, matrixRows } from "./confusion.ts";
import { type Evaluation, formatShare } from "./experiment.ts";
import { DEFAULT_STRATEGY, formatQuizRate, QUIZ_LENGTHS } from "./quiz-simulation.ts";
import { LABELS, type LabeledEntry, type ReviewIndex } from "./review.ts";
import { ANNEX_BUILDINGS, annexSectionCount } from "./sets.ts";

/** Markdown blocks, ready for `docs/eval.md`. `changed` is the result of the second label step. */
export function formatLabels(
  { title, partial }: ReviewIndex,
  entries: readonly LabeledEntry[],
  changed: number,
): string {
  return [
    title,
    ...(partial === null ? [] : [`PARTIAL: ${partial}`]),
    `The second step changed ${changed} of ${entries.length} entries.`,
    formatAblation(entries),
    formatQuizzes(entries),
    formatVerifier(entries),
    formatLabelMatrix(entries),
  ].join("\n\n");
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

/** One row per building and quiz length, because a guest gets the questions of one building. */
function formatQuizzes(entries: readonly LabeledEntry[]): string {
  const banks = Object.values(banksOf(entries));
  const rows = ANNEX_BUILDINGS.flatMap((building) =>
    QUIZ_LENGTHS.map((length) => {
      const rates = banks.map((bank) =>
        formatQuizRate(
          bank.filter((entry) => entry.building === building),
          length,
        ),
      );
      return `| ${building}, ${length} questions | ${rates.join(" | ")} |`;
    }),
  );
  return [
    `| Quizzes with a wrong question (\`wrong_quiz_rate\`), ${DEFAULT_STRATEGY} ` +
      "| Without the verifier | With the verifier |",
    "|---|---|---|",
    ...rows,
  ].join("\n");
}

function formatVerifier(entries: readonly LabeledEntry[]): string {
  const { wrongStopped, goodRejected, noAnswer, duplicates, evaluations } =
    measureVerifier(entries);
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
    ["Questions that only the bank without the verifier has, duplicates in production", duplicates],
  ];
  return [
    "| Work of the verifier | Result |",
    "|---|---|",
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
  ].join("\n");
}

function formatLabelMatrix(entries: readonly LabeledEntry[]): string {
  const cases = entries.flatMap(({ label, verifier }) =>
    verifier === null ? [] : [{ class: label, outcome: verifier }],
  );
  return formatMatrix("Label against verdict", matrixRows(confusionMatrix(LABELS, cases)));
}
