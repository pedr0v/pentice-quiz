import type { Gate } from "../src/domain/gates.ts";
import type { Verdict } from "../src/generation/verify.ts";
import type { LlmClient } from "../src/llm/client.ts";
import { confusionMatrix, formatMatrix, matrixRows } from "./confusion.ts";
import {
  type Evaluation,
  formatPercent,
  formatShare,
  type ItemResult,
  type Runner,
  runLocally,
} from "./experiment.ts";
import { generatorExperiment, sectionBatches } from "./generator-experiment.ts";
import { type Outcome, OUTCOMES, outcomeOf } from "./review.ts";
import type { Origin } from "./sets.ts";
import {
  deterministicLayer,
  verifierCaseCount,
  verifierExperiment,
} from "./verifier-experiment.ts";

export type EvalInput = {
  client: LlmClient;
  model: string;
  timeoutMs: number;
  verifierTimeoutMs: number;
  /** The number of verifier runs. The output of a free model changes between two runs. */
  repeat: number;
  /** Runs the two experiments. The default is the local loop. */
  run?: Runner;
};

export type ModelReport = Awaited<ReturnType<typeof evaluateModel>>;

/**
 * Measures one model in both roles, generator and verifier, with no fallback model. A stop on the
 * rate limit gives a partial report. Its ranges have only the finished verifier runs.
 */
export async function evaluateModel({
  client,
  model,
  timeoutMs,
  verifierTimeoutMs,
  repeat,
  run = runLocally,
}: EvalInput) {
  const generator = await run(generatorExperiment({ client, generatorModels: [model], timeoutMs }));
  const verifierRuns: VerifierRun[] = [];
  let unfinishedRun: VerifierRun | null = null;
  let partial = generator.isStopped
    ? `The generator experiment stopped at item ${generator.itemResults.length} of ` +
      `${sectionBatches.length}. The verifier experiment did not run.`
    : null;
  for (let number = 1; number <= repeat && partial === null; number++) {
    const verifier = await run(
      verifierExperiment({ client, models: [model], timeoutMs: verifierTimeoutMs }),
      number,
    );
    if (verifier.isStopped) {
      unfinishedRun = verifier;
      partial =
        `The verifier experiment stopped in run ${number} of ${repeat}, at item ` +
        `${verifier.itemResults.length} of ${verifierCaseCount}.`;
    } else verifierRuns.push(verifier);
  }

  const batches = generator.itemResults.map(({ output }) => output);
  const rejections = batches.flatMap((batch) => batch.rejections);
  const accepted = batches.flatMap((batch) => batch.accepted);
  const countGate = (gate: Gate) => rejections.filter((item) => item.gate === gate).length;

  const runs = verifierRuns.map(describeRun);
  return {
    model,
    /** Null for a complete report. */
    partial,
    deterministicLayer,
    generator: {
      evaluations: generator.runEvaluations,
      candidates: accepted.length + rejections.length,
      accepted: accepted.length,
      rejectedByGate: {
        schema: countGate("schema"),
        grounding: countGate("grounding"),
        numbers: countGate("numbers"),
        duplicate: countGate("duplicate"),
      },
      rejections,
      errors: batches.flatMap(({ error }) => error ?? []),
    },
    verifier: {
      ranges: summarizeRuns(verifierRuns.map(({ runEvaluations }) => runEvaluations)),
      ...compareRuns(verifierRuns.map(({ itemResults }) => itemResults)),
      runs,
      worstRun: worstRun(runs),
      /** The run in which the eval stopped. No range and no gate uses it. */
      unfinishedRun: unfinishedRun && {
        items: unfinishedRun.itemResults.length,
        ...describeRun(unfinishedRun),
      },
    },
  };
}

type VerifierRun = { itemResults: CaseResult[]; runEvaluations: Evaluation[] };

/** The class of a case is its correct answer: a wrong question or a good one. */
const CLASSES = ["wrong", "good"] as const;

const describeRun = ({ runEvaluations, itemResults }: VerifierRun) => ({
  evaluations: runEvaluations,
  matrix: confusionMatrix(
    CLASSES,
    itemResults.map(({ item, output }) => ({
      class: item.expectedOutput === "disagrees" ? "wrong" : "good",
      outcome: outcomeOf(output.status),
    })),
  ),
  // The IDs of the wrong verdicts show which case to study.
  wrongVerdicts: itemResults
    .filter(({ item, output }) => output.status !== item.expectedOutput)
    .map(({ item, output }) => ({
      id: item.input.id,
      origin: item.input.origin,
      status: output.status,
      reason: output.reason,
    })),
});

/**
 * The number of the run with the lowest catch rate, from 1. For equal rates, the highest false
 * rejection rate and then the most cases without an answer decide. A run without a catch rate is
 * the worst one, because nobody knows what it stops.
 */
export function worstRun(runs: readonly { evaluations: Evaluation[] }[]): number | null {
  const badness = runs.map(({ evaluations }) => {
    const value = (name: string) => evaluations.find((item) => item.name === name)?.value;
    return [
      1 - (value("catch_rate") ?? -1),
      value("false_rejection_rate") ?? 2,
      value("unanswered_rate") ?? 0,
    ] as const;
  });
  const [worst] = badness
    .map((values, index) => ({ values, number: index + 1 }))
    .toSorted(({ values: a }, { values: b }) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return worst?.number ?? null;
}

/** One measure over all runs. `runs` has only the runs with data for the measure. */
export type Range = { name: string; mean: number; min: number; max: number; runs: Evaluation[] };

export function summarizeRuns(runs: readonly Evaluation[][]): Range[] {
  const names = new Set(runs.flat().map(({ name }) => name));
  return [...names].map((name) => {
    const evaluations = runs.flat().filter((item) => item.name === name);
    const values = evaluations.map(({ value }) => value);
    return {
      name,
      mean: values.reduce((sum, value) => sum + value, 0) / values.length,
      min: Math.min(...values),
      max: Math.max(...values),
      runs: evaluations,
    };
  });
}

type CaseResult = ItemResult<
  { id: string; origin: Origin },
  Pick<Verdict, "status" | "reason">,
  Verdict["status"]
>;

/**
 * Separates a model that changes its opinion from a model that sometimes gives no answer. One
 * case can be in both lists. Each run has the cases in one order.
 */
function compareRuns(runs: readonly CaseResult[][]) {
  const cases = (runs[0] ?? []).map(({ item }, index) => ({
    id: item.input.id,
    expected: item.expectedOutput,
    verdicts: runs.map((results) => results[index]!.output.status),
  }));
  return {
    changedVerdicts: cases.filter(
      ({ verdicts }) => verdicts.includes("agrees") && verdicts.includes("disagrees"),
    ),
    casesWithOutage: cases.filter(({ verdicts }) => verdicts.includes("unavailable")),
  };
}

export type GateLimits = {
  minCatchRate: number;
  maxFalseRejection: number;
  maxUnansweredRate: number;
};

/**
 * The reasons why a model does not pass the gate. The worst run decides, because the app gets one
 * run and not the mean. A rate without data in one of the runs also does not pass.
 */
export function gateFailures({ model, verifier }: ModelReport, limits: GateLimits): string[] {
  const rate = (name: string) => {
    const range = verifier.ranges.find((item) => item.name === name);
    return range?.runs.length === verifier.runs.length ? range : undefined;
  };
  const failures: string[] = [];

  const catchRate = rate("catch_rate")?.min;
  if (catchRate === undefined || catchRate < limits.minCatchRate) {
    const value = catchRate ?? "unknown";
    failures.push(`${model}: catch_rate is ${value}, minimum ${limits.minCatchRate}`);
  }
  const maximums = {
    false_rejection_rate: limits.maxFalseRejection,
    unanswered_rate: limits.maxUnansweredRate,
  };
  for (const [name, maximum] of Object.entries(maximums)) {
    const value = rate(name)?.max;
    if (value === undefined || value > maximum) {
      failures.push(`${model}: ${name} is ${value ?? "unknown"}, maximum ${maximum}`);
    }
  }
  return failures;
}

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

/** A Markdown table with one column per model, ready for the README. */
export function formatReports(reports: readonly ModelReport[]): string {
  const cell = (
    evaluations: Evaluation[],
    name: string,
    format: (evaluation: Evaluation) => string,
  ) => {
    const evaluation = evaluations.find((item) => item.name === name);
    return evaluation ? format(evaluation) : "no data";
  };
  const range = (
    { verifier }: ModelReport,
    name: string,
    format: (range: Range, runCount: number) => string = formatRange,
  ) => {
    const found = verifier.ranges.find((item) => item.name === name);
    return found ? format(found, verifier.runs.length) : "no data";
  };

  const worstCounts = ({ verifier }: ModelReport, name: (typeof CLASSES)[number]) => {
    if (verifier.worstRun === null) return "no data";
    const counts: Record<Outcome, number> = verifier.runs[verifier.worstRun - 1]!.matrix[name];
    return OUTCOMES.map((outcome) => `${counts[outcome]} ${outcome}`).join(", ");
  };

  const rows: [string, (report: ModelReport) => string | number][] = [
    [
      "Generator: valid JSON",
      ({ generator }) => cell(generator.evaluations, "valid_json_rate", formatShare),
    ],
    ["Generator: candidates", ({ generator }) => generator.candidates],
    ["Rejected by gate 1, schema", ({ generator }) => generator.rejectedByGate.schema],
    ["Rejected by gate 2, grounding", ({ generator }) => generator.rejectedByGate.grounding],
    ["Rejected by gate 3, numbers", ({ generator }) => generator.rejectedByGate.numbers],
    ["Rejected by gate 4, duplicate", ({ generator }) => generator.rejectedByGate.duplicate],
    ["Accepted by gates 1 to 4", ({ generator }) => generator.accepted],
    [
      "Generator: sections covered",
      ({ generator }) => cell(generator.evaluations, "section_coverage", formatShare),
    ],
    [
      "Generator: multiple-answer questions",
      ({ generator }) => cell(generator.evaluations, "multiple_answer_share", formatShare),
    ],
    [
      "Bad cases that gates 1 to 3 do not detect",
      ({ deterministicLayer: layer }) => `${layer.undetected}/${layer.badCases}`,
    ],
    ["Verifier: catch rate", (report) => range(report, "catch_rate")],
    ["Verifier: false rejection rate", (report) => range(report, "false_rejection_rate")],
    ["Verifier: pairs with two correct verdicts", (report) => range(report, "pair_accuracy")],
    ["Verifier: pairs without two verdicts", (report) => range(report, "pairs_without_verdict")],
    ["Verifier: cases without an answer", (report) => range(report, "unanswered_rate")],
    ["Verifier: wrong questions, worst run", (report) => worstCounts(report, "wrong")],
    ["Verifier: good questions, worst run", (report) => worstCounts(report, "good")],
    [
      "Verifier: cases with a changed verdict",
      ({ verifier }) => (verifier.runs.length > 1 ? verifier.changedVerdicts.length : "no data"),
    ],
    [
      "Verifier: cases with an outage",
      ({ verifier }) => (verifier.runs.length > 0 ? verifier.casesWithOutage.length : "no data"),
    ],
    [
      "Verifier: mean latency per question",
      (report) => range(report, "mean_latency_ms", (latency) => `${Math.round(latency.mean)} ms`),
    ],
    [
      "Verifier: mean tokens per question",
      (report) => range(report, "mean_tokens", (tokens) => String(Math.round(tokens.mean))),
    ],
  ];
  const heading = ({ model, partial }: ModelReport) => (partial ? `${model} (PARTIAL)` : model);
  return [
    `| Measure | ${reports.map(heading).join(" | ")} |`,
    `|---|${reports.map(() => "---|").join("")}`,
    ...rows.map(([label, value]) => `| ${label} | ${reports.map(value).join(" | ")} |`),
    ...reports.flatMap(({ model, partial }) =>
      partial ? ["", `PARTIAL: ${model}. ${partial}`] : [],
    ),
    "",
    formatRuns(reports),
  ].join("\n");
}

/** The confusion matrix of each finished run. */
function formatRuns(reports: readonly ModelReport[]): string {
  const rows = reports.flatMap(({ model, verifier }) =>
    verifier.runs.flatMap(({ matrix }, index) => {
      const mark = index + 1 === verifier.worstRun ? " (worst)" : "";
      return matrixRows(matrix, `${model}, run ${index + 1}${mark}: `);
    }),
  );
  return formatMatrix("Question against verdict", rows);
}
