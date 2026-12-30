import { createDuplicateGate, GATES, runDeterministicGates } from "../src/domain/gates.ts";
import { toQuestion } from "../src/domain/question.ts";
import { secureRandom } from "../src/domain/random.ts";
import { type BatchResult, generateBatch, type Llm } from "../src/generation/generate.ts";
import {
  callLatency,
  type Evaluation,
  type Experiment,
  formatShare,
  type ItemResult,
  type Runner,
  runLocally,
  share,
} from "./experiment.ts";
import {
  acceptanceRate,
  batchesWithoutOutput,
  type BatchInput,
  multipleAnswerShare,
  sectionBatches,
  sectionCoverage,
} from "./generator-experiment.ts";
import { GENERATOR_CALL_ROWS } from "./model-table.ts";
import { outcomeOf, type ReviewEntry } from "./review.ts";
import { ANNEX_BUILDINGS } from "./sets.ts";
import { FINDINGS, findingRates } from "./verifier-experiment.ts";

type Result = ItemResult<BatchInput, BatchResult, null>;

/** The production path: the generator list with its fallback, gates 1 to 4 and the verifier list. */
export function pipelineExperiment(llm: Llm): Experiment<BatchInput, BatchResult, null> {
  // As in production, one duplicate gate holds the questions of all batches of a building.
  const duplicates = new Map(
    ANNEX_BUILDINGS.map((building) => [building, createDuplicateGate([])] as const),
  );
  return {
    name: "pipeline",
    data: sectionBatches,
    task: ({ input: { building, batch, sections } }) =>
      generateBatch(llm, {
        maxCalls: Infinity,
        sections,
        batch,
        duplicates: duplicates.get(building)!,
        random: secureRandom,
      }),
    evaluators: [acceptanceRate],
    runEvaluators: [
      batchesWithoutOutput,
      callLatency("generator"),
      verifierDisagreementRate,
      verifierUnavailableRate,
      findingRates,
      sectionCoverage,
      multipleAnswerShare,
    ],
  };
}

const verdictsOf = (itemResults: Result[]) => itemResults.flatMap(({ output }) => output.verdicts);

/** As in the verifier experiment, a question without a verdict is not a disagreement. */
async function verifierDisagreementRate({ itemResults }: { itemResults: Result[] }) {
  const answered = verdictsOf(itemResults).filter((status) => status !== "unavailable");
  const different = answered.filter((status) => status === "disagrees");
  return share("verifier_disagreement_rate", different.length, answered.length);
}

/** A candidate that no gate checked, because its batch stopped, also has no verdict. */
async function verifierUnavailableRate({ itemResults }: { itemResults: Result[] }) {
  const verdicts = verdictsOf(itemResults);
  const skipped = countSkipped(itemResults);
  const unavailable = verdicts.filter((status) => status === "unavailable").length + skipped;
  return share("verifier_unavailable_rate", unavailable, verdicts.length + skipped);
}

const countSkipped = (itemResults: Result[]) =>
  itemResults.reduce((sum, { output }) => sum + output.skipped.length, 0);

/** A generator call that failed gives a batch without a candidate. */
function batchState({ output }: Result): "complete" | "generator error" | "stopped" {
  if (output.accepted.length + output.rejections.length === 0) return "generator error";
  return output.isRateLimited ? "stopped" : "complete";
}

export type PipelineReport = Awaited<ReturnType<typeof evaluatePipeline>>["report"];

export async function evaluatePipeline(llm: Llm, run: Runner = runLocally) {
  const { itemResults, runEvaluations, stopReason } = await run(pipelineExperiment(llm));
  const outputs = itemResults.map(({ output }) => output);
  const accepted = outputs.flatMap((output) => output.accepted);
  const rejections = outputs.flatMap((output) => output.rejections);
  const skipped = countSkipped(itemResults);

  const states = itemResults.map(batchState);
  const countState = (state: (typeof states)[number]) =>
    states.filter((item) => item === state).length;
  const batchCounts = {
    planned: sectionBatches.length,
    complete: countState("complete"),
    generatorErrors: countState("generator error"),
    stopped: countState("stopped"),
    notRun: sectionBatches.length - itemResults.length,
  };
  const partial =
    batchCounts.complete === batchCounts.planned
      ? null
      : `${batchCounts.complete} of ${batchCounts.planned} batches are complete. Batches with a ` +
        `generator error: ${batchCounts.generatorErrors}. Batches that a rate limit stopped: ` +
        `${batchCounts.stopped}. Candidates that no gate checked: ${skipped}. Batches that did ` +
        `not run: ${batchCounts.notRun}.`;

  return {
    report: {
      /** Null for a complete run. */
      partial,
      stopReason,
      generatorModels: llm.generatorModels,
      verifierModels: llm.verifierModels,
      evaluations: runEvaluations,
      batchCounts,
      batches: itemResults.map(({ item, evaluations }, index) => ({
        id: item.input.id,
        state: states[index]!,
        evaluations,
      })),
      candidates: accepted.length + rejections.length + skipped,
      accepted: accepted.length,
      rejectedByGate: GATES.map((gate) => ({
        gate,
        count: rejections.filter((rejection) => rejection.gate === gate).length,
      })),
      skipped,
      rejections,
      errors: outputs.flatMap(({ errors }) => errors),
    },
    entries: ANNEX_BUILDINGS.flatMap((building) =>
      reviewEntries(itemResults.filter(({ item }) => item.input.building === building)),
    ),
  };
}

/**
 * The candidates of one building that are in the production bank, or in the bank of an app without a
 * verifier. That app records each candidate that passes gates 1 to 4, so its gate 4 rejects other
 * questions than the one of the production bank. This function thus runs these gates again.
 */
function reviewEntries(itemResults: Result[]): ReviewEntry[] {
  const duplicates = createDuplicateGate([]);
  return itemResults.flatMap(({ item, output }) => {
    const { building, sections } = item.input;
    // The three lists of the output have the order of the candidates.
    const accepted = output.accepted.values();
    const statuses = output.verdicts.filter((status) => status !== "agrees").values();
    return output.candidates.flatMap((candidate): ReviewEntry[] => {
      const gates = runDeterministicGates(candidate, sections);
      if (!gates.ok) return [];
      const rejection = output.rejections.find((entry) => entry.candidate === candidate);
      const isSkipped = output.skipped.includes(candidate);
      const isAccepted = !rejection && !isSkipped;
      const question = isAccepted
        ? accepted.next().value!.question
        : toQuestion(gates.candidate, gates.section, secureRandom);
      const status = rejection?.gate === "verifier" ? statuses.next().value! : "unavailable";
      // Gate 4 of production can reject a question that is in the other bank. That is no outage.
      const isDuplicate = rejection?.gate === "duplicate";
      const isInBankWithoutVerifier = duplicates.check(question) === null;
      if (isInBankWithoutVerifier) duplicates.record(question);
      if (!isInBankWithoutVerifier && !isAccepted) return [];
      return [
        {
          building,
          section: gates.section,
          question,
          verifier: isDuplicate ? null : outcomeOf(isAccepted ? "agrees" : status),
          reason: isSkipped
            ? "The batch stopped before this question"
            : (rejection?.reason ?? null),
          isInBankWithoutVerifier,
        },
      ];
    });
  });
}

/** A Markdown table, ready for `docs/eval.md`. */
export function formatPipeline(report: PipelineReport): string {
  const cell = (name: string) => {
    const evaluation = report.evaluations.find((item: Evaluation) => item.name === name);
    return evaluation ? formatShare(evaluation) : "no data";
  };
  const [acceptance] = share("acceptance_rate", report.accepted, report.candidates);
  const { batchCounts } = report;
  const rows: [string, string | number][] = [
    ["Batches complete", `${batchCounts.complete}/${batchCounts.planned}`],
    ["Batches with a generator error", batchCounts.generatorErrors],
    ...GENERATOR_CALL_ROWS.map(([label, value]): [string, string | number] => [
      label,
      value(report),
    ]),
    ["Accepted by all five gates", acceptance ? formatShare(acceptance) : "no data"],
    ...report.rejectedByGate.map(({ gate, count }, index): [string, number] => [
      `Rejected by gate ${index + 1}, ${gate}`,
      count,
    ]),
    ["Not checked, because the batch stopped", report.skipped],
    ["Verifier: disagreement", cell("verifier_disagreement_rate")],
    ["Verifier: no answer", cell("verifier_unavailable_rate")],
    ...FINDINGS.map(([label, finding]): [string, string] => [
      `Verifier: answers ${label}`,
      cell(`${finding}_rate`),
    ]),
    ["Sections covered", cell("section_coverage")],
    ["Multiple-answer questions", cell("multiple_answer_share")],
  ];
  return [
    "| Measure of the pipeline | Result |",
    "|---|---|",
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
    ...(report.partial ? ["", `PARTIAL: ${report.partial}`] : []),
  ].join("\n");
}
