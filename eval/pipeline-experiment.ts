import { createDuplicateGate, GATES, runDeterministicGates } from "../src/domain/gates.ts";
import { toQuestion } from "../src/domain/question.ts";
import { secureRandom } from "../src/domain/random.ts";
import { type BatchResult, generateBatch, type Llm } from "../src/generation/generate.ts";
import {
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
  type BatchInput,
  multipleAnswerShare,
  sectionBatches,
  sectionCoverage,
} from "./generator-experiment.ts";
import { type Outcome, outcomeOf, type ReviewEntry } from "./review.ts";
import { ANNEX_BUILDINGS } from "./sets.ts";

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
      verifierDisagreementRate,
      verifierUnavailableRate,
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
  const { itemResults, runEvaluations, isStopped } = await run(pipelineExperiment(llm));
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
      isStopped,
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
 * The candidates of one building that passed gates 1 to 4. A person labels them, so the review
 * also has the ones that the verifier rejected and the ones without a verdict.
 */
function reviewEntries(itemResults: Result[]): ReviewEntry[] {
  const accepted = itemResults.flatMap(({ item, output }) =>
    output.accepted.map((entry): ReviewEntry => {
      const { building } = item.input;
      return { ...entry, building, verifier: outcomeOf("agrees"), reason: null };
    }),
  );
  const rejected = itemResults.flatMap(({ item, output }) => {
    // `verdicts` and `rejections` have the order of the candidates. A verdict that does not agree
    // is thus the verdict of the verifier rejection at the same position.
    const statuses = output.verdicts.filter((status) => status !== "agrees");
    return output.rejections
      .filter(({ gate }) => gate === "verifier")
      .flatMap(({ candidate, reason }, index) =>
        gateAgain(item.input, candidate, outcomeOf(statuses[index]!), reason),
      );
  });
  // No gate checked a skipped candidate, so gate 4 is also necessary.
  const duplicates = createDuplicateGate(accepted.map(({ question }) => question));
  const skipped = itemResults
    .flatMap(({ item, output }) =>
      output.skipped.flatMap((candidate) =>
        gateAgain(item.input, candidate, "no answer", "The batch stopped before this question"),
      ),
    )
    .filter(({ question }) => duplicates.check(question) === null);
  return [...accepted, ...rejected, ...skipped];
}

/** The output holds a raw candidate. Gates 1 to 3 give its section and the complete quotes. */
function gateAgain(
  { building, sections }: BatchInput,
  candidate: unknown,
  verifier: Outcome,
  reason: string,
): ReviewEntry[] {
  const gates = runDeterministicGates(candidate, sections);
  if (!gates.ok) return [];
  const question = toQuestion(gates.candidate, gates.section, secureRandom);
  return [{ building, section: gates.section, question, verifier, reason }];
}

/** A Markdown table, ready for the README. */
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
    ["Accepted by all five gates", acceptance ? formatShare(acceptance) : "no data"],
    ...report.rejectedByGate.map(({ gate, count }, index): [string, number] => [
      `Rejected by gate ${index + 1}, ${gate}`,
      count,
    ]),
    ["Not checked, because the batch stopped", report.skipped],
    ["Verifier: disagreement", cell("verifier_disagreement_rate")],
    ["Verifier: no answer", cell("verifier_unavailable_rate")],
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
