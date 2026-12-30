import type { Section } from "../src/domain/house-rules.ts";
import type { Question } from "../src/domain/question.ts";
import {
  type Verdict,
  type Verifier,
  type VerifierFinding,
  verifyQuestion,
} from "../src/generation/verify.ts";
import type { LlmClient } from "../src/llm/client.ts";
import { confusionMatrix, formatMatrix, matrixRows } from "./confusion.ts";
import {
  callLatency,
  type Evaluation,
  type Experiment,
  formatPercent,
  formatShare,
  type ItemResult,
  repeatRuns,
  type Runner,
  runLocally,
  share,
} from "./experiment.ts";
import type { LabeledRun } from "./label-files.ts";
import { markUnreliable } from "./model-table.ts";
import { compareRuns, unreliableClasses } from "./report.ts";
import { type Label, LABELS, outcomeOf } from "./review.ts";
import { FINDINGS, findingRates, meanTokens, unansweredRate } from "./verifier-experiment.ts";
import { wilsonInterval } from "./wilson.ts";

/*
 * The verifier answers again the labeled questions of the pipeline runs. A real model wrote these
 * questions, so they are harder than the seed questions and the pairs. The replay also has the
 * questions that the verifier of the pipeline run rejected.
 */

type Input = { id: string; section: Section; question: Question };
export type ReplayCase = { input: Input; expectedOutput: Label };
type Result = ItemResult<Input, Verdict, Label>;

export const replayCases = (runs: readonly LabeledRun[]): ReplayCase[] =>
  runs.flatMap(({ name, entries }) =>
    entries.map(({ id, section, question, label }) => ({
      input: { id: `${name}: ${id}`, section, question },
      expectedOutput: label,
    })),
  );

export function replayExperiment(
  verifier: Verifier,
  cases: ReplayCase[],
): Experiment<Input, Verdict, Label> {
  return {
    name: "replay",
    data: cases,
    task: ({ input }) => verifyQuestion(verifier, input.section, input.question),
    evaluators: [
      async ({ output: { status, reason } }) =>
        status === "unavailable"
          ? []
          : { name: "rejected", value: status === "disagrees" ? 1 : 0, comment: reason },
    ],
    runEvaluators: [
      rejectionRates,
      lostGoodQuestions,
      callLatency("verifier"),
      findingRates,
      meanTokens,
      unansweredRate,
    ],
  };
}

/** One rate for each label. As in the verifier experiment, a rate skips a case without an answer. */
async function rejectionRates({ itemResults }: { itemResults: Result[] }) {
  return LABELS.flatMap((label) => {
    const answered = itemResults.filter(
      ({ item, output }) => item.expectedOutput === label && output.status !== "unavailable",
    );
    const rejected = answered.filter(({ output }) => output.status === "disagrees");
    return share(`${label}_rejected`, rejected.length, answered.length);
  });
}

/** What the verifier costs. Production rejects a question without an answer too. */
async function lostGoodQuestions({ itemResults }: { itemResults: Result[] }) {
  const good = itemResults.filter(({ item }) => item.expectedOutput === "ok");
  const lost = good.filter(({ output }) => output.status !== "agrees");
  // Only the last call can have such a decision, because it ends the search for an answer.
  const unclear = lost.filter(({ output }) =>
    output.calls.at(-1)?.findings?.includes("unclear_decision" satisfies VerifierFinding),
  );
  return [
    ...share("ok_unclear", unclear.length, good.length),
    ...share("ok_lost", lost.length, good.length),
  ];
}

type ReplayInput = {
  client: LlmClient;
  model: string;
  timeoutMs: number;
  repeat: number;
  runs: readonly LabeledRun[];
  run?: Runner;
};

export type ReplayReport = Awaited<ReturnType<typeof evaluateReplay>>;

/** Measures one model with no fallback model. */
export async function evaluateReplay({
  client,
  model,
  timeoutMs,
  repeat,
  runs: sources,
  run = runLocally,
}: ReplayInput) {
  const cases = replayCases(sources);
  const experiment = replayExperiment({ client, models: [model], timeoutMs }, cases);
  const { finished, unfinished } = await repeatRuns(run, experiment, repeat);
  return {
    model,
    /** Null for a complete report. */
    partial:
      unfinished &&
      `The replay stopped in run ${finished.length + 1} of ${repeat}, at item ` +
        `${unfinished.itemResults.length} of ${cases.length}.`,
    stopReason: unfinished?.stopReason ?? null,
    caseCount: cases.length,
    sources: sources.map(({ name, entries }) => ({
      name,
      labels: Object.fromEntries(
        LABELS.map((label) => [label, entries.filter((entry) => entry.label === label).length]),
      ) as Record<Label, number>,
    })),
    ...compareRuns(finished.map(({ itemResults }) => itemResults)),
    runs: finished.map(describeRun),
    /** The run in which the eval stopped. The tables do not use it. */
    unfinishedRun: unfinished && describeRun(unfinished),
  };
}

const describeRun = ({
  itemResults,
  runEvaluations,
}: {
  itemResults: Result[];
  runEvaluations: Evaluation[];
}) => {
  const matrix = confusionMatrix(
    LABELS,
    itemResults.map(({ item, output }) => ({
      class: item.expectedOutput,
      outcome: outcomeOf(output.status),
    })),
  );
  return {
    evaluations: runEvaluations,
    matrix,
    unreliable: unreliableClasses(LABELS, matrix),
    verdicts: itemResults.map(({ item: { input, expectedOutput }, output }) => ({
      id: input.id,
      label: expectedOutput,
      prompt: input.question.prompt,
      verdict: outcomeOf(output.status),
      reason: output.reason,
    })),
  };
};

const NOTES = [
  "The labels of the first two pipeline runs are older than the standard of the owner for options.",
  "The prompt rules were written after the wrong questions of these runs were known. A catch of these " +
    "questions is thus no proof for new questions.",
  "The rejection rate of the `ok` questions is the useful new number: it is on real questions.",
  "An `ok` question without an answer is also lost in production, because the app rejects it. The rejection " +
    "rate does not count it.",
];

/** Markdown blocks, ready for the README. */
export function formatReplay(report: ReplayReport): string {
  const { runs, sources, caseCount } = report;
  return [
    ...NOTES.map((note) => `- ${note}`),
    "",
    ...sources.map(
      ({ name, labels }) =>
        `${name}: ${LABELS.map((label) => `${labels[label]} ${label}`).join(", ")}`,
    ),
    `Questions per run: ${caseCount}`,
    ...(report.partial === null ? [] : [`PARTIAL: ${report.partial}`]),
    ...(runs.length === 0 ? [] : ["", formatRates(report), "", formatLists(report)]),
  ].join("\n");
}

function formatRates({ runs, changedVerdicts, casesWithOutage }: ReplayReport): string {
  type Run = (typeof runs)[number];
  const find = ({ evaluations }: Run, name: string) =>
    evaluations.find((item) => item.name === name);
  const rate = (name: string) => (run: Run) => {
    const evaluation = find(run, name);
    return evaluation ? formatShare(evaluation) : "no data";
  };
  const rejectionRate = (label: Label) => (run: Run) =>
    markUnreliable({ runs: [run] }, label, rate(`${label}_rejected`)(run));
  const interval = (label: Label) => (run: Run) => {
    const { accepted, rejected } = run.matrix[label];
    if (accepted + rejected === 0) return "no data";
    const { low, high } = wilsonInterval(rejected, accepted + rejected);
    const cell = `${formatPercent(low)} to ${formatPercent(high)}`;
    return markUnreliable({ runs: [run] }, label, cell);
  };
  const number = (name: string, unit: string) => (run: Run) => {
    const evaluation = find(run, name);
    return evaluation ? `${evaluation.value}${unit}` : "no data";
  };
  const rows: [string, (run: Run) => string][] = [
    ["`wrong` rejected, the catch rate", rejectionRate("wrong")],
    ["`wrong` rejected, 95% interval", interval("wrong")],
    ["`poor` rejected", rejectionRate("poor")],
    ["`poor` rejected, 95% interval", interval("poor")],
    ["`ok` rejected, the false rejection rate", rejectionRate("ok")],
    ["`ok` rejected, 95% interval", interval("ok")],
    ["`ok` rejected with a decision that is not clear", rate("ok_unclear")],
    ["`ok` rejected or without an answer", rate("ok_lost")],
    ["Questions without an answer", rate("unanswered_rate")],
    ["Mean latency of a call with an output", number("verifier_mean_latency_ms", " ms")],
    ["Maximum latency of a call with an output", number("verifier_max_latency_ms", " ms")],
    ["Calls that reached the timeout", rate("verifier_timeout_rate")],
    ...FINDINGS.map(([label, finding]): [string, ReturnType<typeof rate>] => [
      `Answers ${label}`,
      rate(`${finding}_rate`),
    ]),
    ["Mean tokens per question", number("mean_tokens", "")],
  ];
  return [
    `| Measure of the replay | ${runs.map((_, index) => `Run ${index + 1}`).join(" | ")} |`,
    `|---|${runs.map(() => "---|").join("")}`,
    ...rows.map(([label, value]) => `| ${label} | ${runs.map(value).join(" | ")} |`),
    "",
    formatMatrix(
      "Label against verdict",
      runs.flatMap(({ matrix }, index) => matrixRows(matrix, `run ${index + 1}: `)),
    ),
    ...(runs.length === 1
      ? []
      : ["", `Questions with a changed verdict: ${changedVerdicts.length}`]),
    ...(runs.length === 1 ? [] : [`Questions with an outage: ${casesWithOutage.length}`]),
  ].join("\n");
}

// The most important list first.
const LISTED = ["wrong", "poor", "ok"] as const satisfies readonly Label[];

/** Each `wrong` and `poor` question, and each `ok` question that a run rejected. */
function formatLists({ runs, changedVerdicts }: ReplayReport): string {
  const changed = new Set(changedVerdicts.map(({ id }) => id));
  const lists = LISTED.map((label) => {
    const lines = runs[0]!.verdicts.flatMap((first, index) => {
      if (first.label !== label) return [];
      const verdicts = runs.map((run) => run.verdicts[index]!);
      if (label === "ok" && !verdicts.some(({ verdict }) => verdict === "rejected")) return [];
      return [
        `- ${first.id}${changed.has(first.id) ? " (changed verdict)" : ""}: ${first.prompt}`,
        ...verdicts.map(({ verdict, reason }, run) => `  - run ${run + 1}: ${verdict}. ${reason}`),
      ];
    });
    const title = label === "ok" ? "Rejected questions with the label" : "Questions with the label";
    return [`${title} \`${label}\`:`, ...(lines.length === 0 ? ["- none"] : lines)].join("\n");
  });
  return lists.join("\n\n");
}
