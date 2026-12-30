import { formatMatrix, matrixRows } from "./confusion.ts";
import { type Evaluation, formatPercent, formatShare } from "./experiment.ts";
import type {
  GeneratorReport,
  ModelReport,
  QuestionClass,
  Range,
  VerifierReport,
} from "./report.ts";
import { type Outcome, OUTCOMES } from "./review.ts";
import { ERROR_KINDS } from "./sets.ts";
import { FINDINGS } from "./verifier-experiment.ts";
import { wilsonInterval } from "./wilson.ts";

/**
 * The interval of the worst run of one rate: the lowest catch rate, or the highest false rejection
 * rate. For equal rates, the run with fewer answers has the wider interval.
 */
function worstInterval({ runs }: VerifierReport, name: QuestionClass): string {
  const [worst] = runs
    .map(({ matrix }) => {
      const { accepted, rejected } = matrix[name];
      return { rejected, answered: accepted + rejected };
    })
    .filter(({ answered }) => answered > 0)
    .toSorted((a, b) => {
      const difference = a.rejected / a.answered - b.rejected / b.answered;
      return (name === "wrong" ? difference : -difference) || a.answered - b.answered;
    });
  if (!worst) return "no data";
  const { low, high } = wilsonInterval(worst.rejected, worst.answered);
  return `${formatPercent(low)} to ${formatPercent(high)} (${worst.rejected}/${worst.answered})`;
}

/** The gate fails for such a rate. A cell without data needs no mark. */
export const markUnreliable = <Class extends string>(
  { runs }: { runs: readonly { unreliable: readonly Class[] }[] },
  name: Class,
  cell: string,
) =>
  cell !== "no data" && runs.some(({ unreliable }) => unreliable.includes(name))
    ? `${cell}, NOT RELIABLE`
    : cell;

/**
 * One run gives "83% (10/12)". More runs give "81% (75% to 92%, 3 runs)", or
 * "81% (75% to 92%, data in 2 of 3 runs)".
 */
export function formatRange({ mean, min, max, runs }: Range, runCount: number): string {
  if (runCount === 1) return formatShare(runs[0]!);
  const count =
    runs.length === runCount ? `${runCount} runs` : `data in ${runs.length} of ${runCount} runs`;
  return `${formatPercent(mean)} (${formatPercent(min)} to ${formatPercent(max)}, ${count})`;
}

type Rows<Part> = [string, (part: Part) => string | number][];

const findShare = (evaluations: Evaluation[], name: string) => {
  const evaluation = evaluations.find((item) => item.name === name);
  return evaluation ? formatShare(evaluation) : "no data";
};

const findMs = (evaluations: Evaluation[], name: string) => {
  const evaluation = evaluations.find((item) => item.name === name);
  return evaluation ? `${evaluation.value} ms` : "no data";
};

/** The two experiments with a generator show these rows. */
export const GENERATOR_CALL_ROWS: Rows<{ evaluations: Evaluation[] }> = [
  [
    "Generator: batches without an output",
    ({ evaluations }) => findShare(evaluations, "batches_without_output"),
  ],
  [
    "Generator: mean latency of a call with an output",
    ({ evaluations }) => findMs(evaluations, "generator_mean_latency_ms"),
  ],
  [
    "Generator: maximum latency of a call with an output",
    ({ evaluations }) => findMs(evaluations, "generator_max_latency_ms"),
  ],
  [
    "Generator: calls that reached the timeout",
    ({ evaluations }) => findShare(evaluations, "generator_timeout_rate"),
  ],
];

const GENERATOR_ROWS: Rows<GeneratorReport> = [
  ...GENERATOR_CALL_ROWS,
  ["Generator: valid JSON", ({ evaluations }) => findShare(evaluations, "valid_json_rate")],
  [
    "Generator: outputs with a usable question",
    ({ evaluations }) => findShare(evaluations, "usable_output_rate"),
  ],
  ["Generator: candidates", ({ candidates }) => candidates],
  ["Rejected by gate 1, schema", ({ rejectedByGate }) => rejectedByGate.schema],
  ["Rejected by gate 2, grounding", ({ rejectedByGate }) => rejectedByGate.grounding],
  ["Rejected by gate 3, numbers", ({ rejectedByGate }) => rejectedByGate.numbers],
  ["Rejected by gate 4, duplicate", ({ rejectedByGate }) => rejectedByGate.duplicate],
  ["Accepted by gates 1 to 4", ({ accepted }) => accepted],
  ["Generator: sections covered", ({ evaluations }) => findShare(evaluations, "section_coverage")],
  [
    "Generator: multiple-answer questions",
    ({ evaluations }) => findShare(evaluations, "multiple_answer_share"),
  ],
];

const findRange = (
  { ranges, runs }: VerifierReport,
  name: string,
  format: (range: Range, runCount: number) => string = formatRange,
) => {
  const range = ranges.find((item) => item.name === name);
  return range ? format(range, runs.length) : "no data";
};

const worstCounts = ({ runs, worstRun: number }: VerifierReport, name: QuestionClass) => {
  if (number === null) return "no data";
  const counts: Record<Outcome, number> = runs[number - 1]!.matrix[name];
  return OUTCOMES.map((outcome) => `${counts[outcome]} ${outcome}`).join(", ");
};

const VERIFIER_ROWS: Rows<VerifierReport> = [
  [
    "Bad cases that gates 1 to 3 do not detect",
    ({ deterministicLayer: layer }) => `${layer.undetected}/${layer.badCases}`,
  ],
  ["Verifier: cases per run", ({ caseCount }) => caseCount],
  [
    "Verifier: catch rate",
    (report) => markUnreliable(report, "wrong", findRange(report, "catch_rate")),
  ],
  [
    "Verifier: catch rate, 95% interval",
    (report) => markUnreliable(report, "wrong", worstInterval(report, "wrong")),
  ],
  [
    "Verifier: false rejection rate",
    (report) => markUnreliable(report, "good", findRange(report, "false_rejection_rate")),
  ],
  [
    "Verifier: false rejection rate, 95% interval",
    (report) => markUnreliable(report, "good", worstInterval(report, "good")),
  ],
  ["Verifier: wrong questions, worst run", (report) => worstCounts(report, "wrong")],
  ["Verifier: good questions, worst run", (report) => worstCounts(report, "good")],
  ["Verifier: pairs with two correct verdicts", (report) => findRange(report, "pair_accuracy")],
  ["Verifier: pairs without two verdicts", (report) => findRange(report, "pairs_without_verdict")],
  ["Verifier: cases without an answer", (report) => findRange(report, "unanswered_rate")],
  [
    "Verifier: cases with a changed verdict",
    ({ runs, changedVerdicts }) => (runs.length > 1 ? changedVerdicts.length : "no data"),
  ],
  [
    "Verifier: cases with an outage",
    ({ runs, casesWithOutage }) => (runs.length > 0 ? casesWithOutage.length : "no data"),
  ],
  [
    "Verifier: mean latency of a call with an output",
    (report) =>
      findRange(report, "verifier_mean_latency_ms", ({ mean }) => `${Math.round(mean)} ms`),
  ],
  [
    "Verifier: maximum latency of a call with an output",
    (report) => findRange(report, "verifier_max_latency_ms", ({ max }) => `${max} ms`),
  ],
  [
    "Verifier: calls that reached the timeout",
    (report) => findRange(report, "verifier_timeout_rate"),
  ],
  ...FINDINGS.map(([label, finding]): Rows<VerifierReport>[number] => [
    `Verifier: answers ${label}`,
    (report) => findRange(report, `${finding}_rate`),
  ]),
  [
    "Verifier: mean tokens per question",
    (report) => findRange(report, "mean_tokens", ({ mean }) => String(Math.round(mean))),
  ],
];

/** The rows of one experiment, or nothing if the command did not ask for it. */
function formatRows<Part>(rows: Rows<Part>, parts: readonly (Part | null)[]): string[] {
  if (parts.every((part) => part === null)) return [];
  return rows.map(([label, value]) => {
    const cells = parts.map((part) => (part === null ? "not run" : value(part)));
    return `| ${label} | ${cells.join(" | ")} |`;
  });
}

/**
 * `PARTIAL` means that the eval did not send each item. A model without an output for a batch is a
 * complete measurement of a bad result, but its other generator measures have fewer batches.
 */
function heading({ model, partial, generator }: ModelReport): string {
  const missing = generator?.evaluations.find(({ name }) => name === "batches_without_output");
  return [
    model,
    ...(partial ? ["(PARTIAL)"] : []),
    ...(missing && missing.value > 0 ? [`(NO OUTPUT for ${missing.comment} batches)`] : []),
  ].join(" ");
}

/** Markdown tables with one column per model, ready for `docs/eval.md`. */
export function formatReports(reports: readonly ModelReport[]): string {
  const generators = reports.map(({ generator }) => generator);
  const verifiers = reports.map(({ verifier }) => verifier);
  const table = [
    `| Measure | ${reports.map(heading).join(" | ")} |`,
    `|---|${reports.map(() => "---|").join("")}`,
    ...formatRows(GENERATOR_ROWS, generators),
    ...formatRows(VERIFIER_ROWS, verifiers),
  ].join("\n");
  const notes = reports.flatMap(({ model, partial }) =>
    partial ? [`PARTIAL: ${model}. ${partial}`] : [],
  );
  return [table, ...notes, ...formatKinds(reports), ...formatRuns(reports)].join("\n\n");
}

/** The catch rate of each kind of error, over the verdicts of all finished runs. */
function formatKinds(reports: readonly ModelReport[]): string[] {
  const columns = reports.flatMap(({ model, verifier }) =>
    verifier && verifier.runs.length > 0 ? [{ model, rates: verifier.catchRateByKind }] : [],
  );
  if (columns.length === 0) return [];
  return [
    [
      `| Catch rate for each error kind | ${columns.map(({ model }) => model).join(" | ")} |`,
      `|---|${columns.map(() => "---|").join("")}`,
      ...ERROR_KINDS.map((kind, index) => {
        const cells = columns.map(({ rates }) => {
          const { rate } = rates[index]!;
          return rate === null ? "no data" : formatShare(rate);
        });
        return `| \`${kind}\` | ${cells.join(" | ")} |`;
      }),
    ].join("\n"),
  ];
}

/** The confusion matrix of each finished run. */
function formatRuns(reports: readonly ModelReport[]): string[] {
  const rows = reports.flatMap(({ model, verifier }) =>
    (verifier?.runs ?? []).flatMap(({ matrix }, index) => {
      const mark = index + 1 === verifier!.worstRun ? " (worst)" : "";
      return matrixRows(matrix, `${model}, run ${index + 1}${mark}: `);
    }),
  );
  return rows.length === 0 ? [] : [formatMatrix("Question against verdict", rows)];
}
