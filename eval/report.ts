import type { Gate } from "../src/domain/gates.ts";
import type { LlmClient } from "../src/llm/client.ts";
import { type Evaluation, type Runner, runLocally } from "./experiment.ts";
import { generatorExperiment } from "./generator-experiment.ts";
import { deterministicLayer, verifierExperiment } from "./verifier-experiment.ts";

export type EvalInput = {
  client: LlmClient;
  model: string;
  timeoutMs: number;
  /** Runs the two experiments. The default is the local loop. */
  run?: Runner;
};

export type ModelReport = Awaited<ReturnType<typeof evaluateModel>>;

/** Measures one model in both roles, generator and verifier, with no fallback model. */
export async function evaluateModel({ client, model, timeoutMs, run = runLocally }: EvalInput) {
  const generator = await run(generatorExperiment({ client, generatorModels: [model], timeoutMs }));
  const verifier = await run(verifierExperiment({ client, models: [model], timeoutMs }));

  const batches = generator.itemResults.map(({ output }) => output);
  const rejections = batches.flatMap((batch) => batch.rejections);
  const accepted = batches.flatMap((batch) => batch.accepted);
  const countGate = (gate: Gate) => rejections.filter((item) => item.gate === gate).length;

  return {
    model,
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
      evaluations: verifier.runEvaluations,
      // The IDs of the wrong verdicts show which case to study.
      wrongVerdicts: verifier.itemResults
        .filter(({ item, output }) => output.status !== item.expectedOutput)
        .map(({ item, output }) => ({
          id: item.input.id,
          status: output.status,
          reason: output.reason,
        })),
    },
  };
}

export type GateLimits = { minCatchRate: number; maxFalseRejection: number };

/** The reasons why a model does not pass the gate. A rate without data also does not pass. */
export function gateFailures(
  { model, verifier }: ModelReport,
  { minCatchRate, maxFalseRejection }: GateLimits,
): string[] {
  const rate = (name: string) => verifier.evaluations.find((item) => item.name === name)?.value;
  const catchRate = rate("catch_rate");
  const falseRejection = rate("false_rejection_rate");
  const failures: string[] = [];
  if (catchRate === undefined || catchRate < minCatchRate) {
    failures.push(`${model}: catch_rate is ${catchRate ?? "unknown"}, minimum ${minCatchRate}`);
  }
  if (falseRejection === undefined || falseRejection > maxFalseRejection) {
    const value = falseRejection ?? "unknown";
    failures.push(`${model}: false_rejection_rate is ${value}, maximum ${maxFalseRejection}`);
  }
  return failures;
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
  const percent = ({ value, comment }: Evaluation) => `${Math.round(value * 100)}% (${comment})`;

  const rows: [string, (report: ModelReport) => string | number][] = [
    [
      "Generator: valid JSON",
      ({ generator }) => cell(generator.evaluations, "valid_json_rate", percent),
    ],
    ["Generator: candidates", ({ generator }) => generator.candidates],
    ["Rejected by gate 1, schema", ({ generator }) => generator.rejectedByGate.schema],
    ["Rejected by gate 2, grounding", ({ generator }) => generator.rejectedByGate.grounding],
    ["Rejected by gate 3, numbers", ({ generator }) => generator.rejectedByGate.numbers],
    ["Rejected by gate 4, duplicate", ({ generator }) => generator.rejectedByGate.duplicate],
    ["Accepted by gates 1 to 4", ({ generator }) => generator.accepted],
    [
      "Generator: sections covered",
      ({ generator }) => cell(generator.evaluations, "section_coverage", percent),
    ],
    [
      "Generator: multiple-answer questions",
      ({ generator }) => cell(generator.evaluations, "multiple_answer_share", percent),
    ],
    [
      "Bad cases that gates 1 to 3 do not detect",
      ({ deterministicLayer: layer }) => `${layer.undetected}/${layer.badCases}`,
    ],
    ["Verifier: catch rate", ({ verifier }) => cell(verifier.evaluations, "catch_rate", percent)],
    [
      "Verifier: false rejection rate",
      ({ verifier }) => cell(verifier.evaluations, "false_rejection_rate", percent),
    ],
    [
      "Verifier: cases without an answer",
      ({ verifier }) => cell(verifier.evaluations, "unanswered", ({ value }) => String(value)),
    ],
    [
      "Verifier: mean latency per question",
      ({ verifier }) => cell(verifier.evaluations, "mean_latency_ms", ({ value }) => `${value} ms`),
    ],
    [
      "Verifier: mean tokens per question",
      ({ verifier }) => cell(verifier.evaluations, "mean_tokens", ({ value }) => String(value)),
    ],
  ];
  return [
    `| Measure | ${reports.map(({ model }) => model).join(" | ")} |`,
    `|---|${reports.map(() => "---|").join("")}`,
    ...rows.map(([label, value]) => `| ${label} | ${reports.map(value).join(" | ")} |`),
  ].join("\n");
}
