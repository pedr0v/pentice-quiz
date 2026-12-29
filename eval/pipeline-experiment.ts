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
import type { ReviewEntry } from "./review.ts";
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

async function verifierUnavailableRate({ itemResults }: { itemResults: Result[] }) {
  const verdicts = verdictsOf(itemResults);
  const unavailable = verdicts.filter((status) => status === "unavailable");
  return share("verifier_unavailable_rate", unavailable.length, verdicts.length);
}

export type PipelineReport = Awaited<ReturnType<typeof evaluatePipeline>>["report"];

export async function evaluatePipeline(llm: Llm, run: Runner = runLocally) {
  const { itemResults, runEvaluations } = await run(pipelineExperiment(llm));
  const outputs = itemResults.map(({ output }) => output);
  const accepted = outputs.flatMap((output) => output.accepted);
  const rejections = outputs.flatMap((output) => output.rejections);
  return {
    report: {
      generatorModels: llm.generatorModels,
      verifierModels: llm.verifierModels,
      evaluations: runEvaluations,
      batches: itemResults.map(({ item, evaluations }) => ({ id: item.input.id, evaluations })),
      candidates: accepted.length + rejections.length,
      accepted: accepted.length,
      rejectedByGate: GATES.map((gate) => ({
        gate,
        count: rejections.filter((rejection) => rejection.gate === gate).length,
      })),
      rejections,
      errors: outputs.flatMap(({ errors }) => errors),
    },
    entries: {
      accepted: itemResults.flatMap(({ item, output }) =>
        output.accepted.map(({ question }) => ({ building: item.input.building, question })),
      ),
      rejected: itemResults.flatMap(disagreements),
    },
  };
}

/** The candidates that passed gates 1 to 4, and that the verifier answered in another way. */
function disagreements({ item, output }: Result): ReviewEntry[] {
  const { building, sections } = item.input;
  // `verdicts` and `rejections` have the order of the candidates. A verdict that does not agree
  // is thus the verdict of the verifier rejection at the same position.
  const statuses = output.verdicts.filter((status) => status !== "agrees");
  return output.rejections
    .filter(({ gate }) => gate === "verifier")
    .filter((_, index) => statuses[index] === "disagrees")
    .flatMap(({ candidate, reason }) => {
      // A rejection holds the raw candidate. The gates give the complete quotes again.
      const gates = runDeterministicGates(candidate, sections);
      if (!gates.ok) return [];
      return [
        { building, question: toQuestion(gates.candidate, gates.section, secureRandom), reason },
      ];
    });
}

/** A Markdown table, ready for the README. */
export function formatPipeline(report: PipelineReport): string {
  const cell = (name: string) => {
    const evaluation = report.evaluations.find((item: Evaluation) => item.name === name);
    return evaluation ? formatShare(evaluation) : "no data";
  };
  const [acceptance] = share("acceptance_rate", report.accepted, report.candidates);
  const rows: [string, string | number][] = [
    ["Accepted by all five gates", acceptance ? formatShare(acceptance) : "no data"],
    ...report.rejectedByGate.map(({ gate, count }, index): [string, number] => [
      `Rejected by gate ${index + 1}, ${gate}`,
      count,
    ]),
    ["Verifier: disagreement", cell("verifier_disagreement_rate")],
    ["Verifier: no answer", cell("verifier_unavailable_rate")],
    ["Sections covered", cell("section_coverage")],
    ["Multiple-answer questions", cell("multiple_answer_share")],
  ];
  return [
    "| Measure of the pipeline | Result |",
    "|---|---|",
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
  ].join("\n");
}
