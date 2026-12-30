import { envelopeSchema } from "../src/domain/candidate.ts";
import { createDuplicateGate, type Gate, runDeterministicGates } from "../src/domain/gates.ts";
import type { Section } from "../src/domain/house-rules.ts";
import { parseJsonOutput } from "../src/domain/json-output.ts";
import { secureRandom } from "../src/domain/random.ts";
import { toQuestion } from "../src/domain/question.ts";
import { type AcceptedQuestion, askForCandidates, type Llm } from "../src/generation/generate.ts";
import { GENERATION_STRATEGIES, type GenerationBatch } from "../src/generation/strategies.ts";
import type { LlmCall } from "../src/llm/ask.ts";
import type { LlmClient } from "../src/llm/client.ts";
import { type Experiment, type ItemResult, maximum, mean, share } from "./experiment.ts";
import { ANNEX_BUILDINGS, type AnnexBuilding, annexHouseRules } from "./sets.ts";

export type BatchInput = {
  id: string;
  building: AnnexBuilding;
  batch: GenerationBatch;
  sections: Section[];
};
export type GeneratorOutput = {
  accepted: AcceptedQuestion[];
  rejections: { gate: Gate; reason: string }[];
  error: string | null;
  calls: LlmCall[];
  isRateLimited: boolean;
  outputs: OutputCounts;
};
/** An HTTP error or a timeout is not an output. A repair request gives one more output. */
type OutputCounts = {
  total: number;
  /** Valid JSON with the correct envelope. The questions in it can be wrong. */
  validJson: number;
  /** One question or more passes gate 1, so it has the right shape and names a section that exists. */
  usable: number;
};
type Result = ItemResult<BatchInput, GeneratorOutput, null>;
type WithCalls = { itemResults: ItemResult<BatchInput, { calls: LlmCall[] }, null>[] };
/** The part of the output that the pipeline experiment also has. */
type Gated = Pick<GeneratorOutput, "accepted"> & { rejections: unknown[]; skipped?: unknown[] };
type GatedResult = ItemResult<BatchInput, Gated, null>;

/** One item per section batch. A generated question has no expected output. */
export const sectionBatches = ANNEX_BUILDINGS.flatMap((building) => {
  const rules = annexHouseRules(building);
  return GENERATION_STRATEGIES.by_section({ rules, bank: [], missed: [] }).map((batch, index) => ({
    input: { id: `${building}: batch ${index + 1}`, building, batch, sections: rules.sections },
    expectedOutput: null,
  }));
});

function passesGate1(candidate: unknown, sections: readonly Section[]): boolean {
  const gates = runDeterministicGates(candidate, sections);
  return gates.ok || gates.gate !== "schema";
}

/** The generator plus gates 1 to 4. The other experiments measure the verifier. */
export function generatorExperiment(
  llm: Omit<Llm, "verifierModels" | "verifierTimeoutMs">,
): Experiment<BatchInput, GeneratorOutput, null> {
  return {
    name: "generator",
    data: sectionBatches,
    async task({ input: { batch, sections } }) {
      const texts: string[] = [];
      const client: LlmClient = {
        ...llm.client,
        async complete(request) {
          const answer = await llm.client.complete(request);
          texts.push(answer.text);
          return answer;
        },
      };
      const answer = await askForCandidates({ ...llm, client }, batch);
      const envelopes = texts.map((text) => parseJsonOutput(text, envelopeSchema));
      const output: GeneratorOutput = {
        accepted: [],
        rejections: [],
        error: answer.ok ? null : answer.error,
        calls: answer.calls,
        isRateLimited: !answer.ok && answer.isRateLimited,
        outputs: {
          total: texts.length,
          validJson: envelopes.filter(({ ok }) => ok).length,
          usable: envelopes.filter(
            (envelope) =>
              envelope.ok &&
              envelope.value.questions.some((candidate) => passesGate1(candidate, sections)),
          ).length,
        },
      };
      const duplicates = createDuplicateGate([]);
      // The app drops an output in which no question passes gate 1. Here its questions also count.
      const candidates = envelopes.flatMap((envelope) =>
        envelope.ok ? envelope.value.questions : [],
      );
      for (const candidate of candidates) {
        const gates = runDeterministicGates(candidate, sections);
        if (!gates.ok) {
          output.rejections.push({ gate: gates.gate, reason: gates.reason });
          continue;
        }
        const question = toQuestion(gates.candidate, gates.section, secureRandom);
        const duplicate = duplicates.check(question);
        if (duplicate) {
          output.rejections.push({ gate: "duplicate", reason: duplicate });
          continue;
        }
        duplicates.record(question);
        output.accepted.push({ question, section: gates.section });
      }
      return output;
    },
    evaluators: [outputShares, acceptanceRate],
    runEvaluators: [
      batchesWithoutOutput,
      outputRates,
      sectionCoverage,
      multipleAnswerShare,
      generatorLatency,
    ],
  };
}

async function outputShares({ output: { outputs } }: { output: GeneratorOutput }) {
  return [
    ...share("valid_json", outputs.validJson, outputs.total),
    ...share("usable_output", outputs.usable, outputs.total),
  ];
}

export async function acceptanceRate({
  output: { accepted, rejections, skipped = [] },
}: {
  output: Gated;
}) {
  return share(
    "acceptance_rate",
    accepted.length,
    accepted.length + rejections.length + skipped.length,
  );
}

async function outputRates({ itemResults }: { itemResults: Result[] }) {
  const sum = (count: keyof OutputCounts) =>
    itemResults.reduce((total, { output }) => total + output.outputs[count], 0);
  return [
    ...share("valid_json_rate", sum("validJson"), sum("total")),
    ...share("usable_output_rate", sum("usable"), sum("total")),
  ];
}

/** The generator calls that gave a text. An HTTP error or a timeout gives none. */
const outputCalls = ({ calls }: { calls: LlmCall[] }) =>
  calls.filter(({ purpose, outcome }) => purpose === "generate" && outcome !== "error");

/** The other rates do not count such a batch, so 1 good output of 6 batches can give 100%. */
export async function batchesWithoutOutput({ itemResults }: WithCalls) {
  const missing = itemResults.filter(({ output }) => outputCalls(output).length === 0);
  return share("batches_without_output", missing.length, itemResults.length);
}

/** An operator compares these numbers with LLM_TIMEOUT_MS, the limit of one call. */
export async function generatorLatency({ itemResults }: WithCalls) {
  const latencies = itemResults
    .flatMap(({ output }) => outputCalls(output))
    .map(({ latencyMs }) => latencyMs);
  return [
    ...mean("generator_mean_latency_ms", latencies),
    ...maximum("generator_max_latency_ms", latencies),
  ];
}

export async function sectionCoverage({ itemResults }: { itemResults: GatedResult[] }) {
  // The batches of one building have different sections, so the counts add up.
  const covered = itemResults.map(
    ({ output }) => new Set(output.accepted.map(({ section }) => section.name)).size,
  );
  const total = itemResults.map(({ item }) => item.input.batch.passages.length);
  const sum = (values: number[]) => values.reduce((result, value) => result + value, 0);
  return share("section_coverage", sum(covered), sum(total));
}

export async function multipleAnswerShare({ itemResults }: { itemResults: GatedResult[] }) {
  const accepted = itemResults.flatMap(({ output }) => output.accepted);
  const multiple = accepted.filter(({ question }) => question.correctOptionIds.length > 1);
  return share("multiple_answer_share", multiple.length, accepted.length);
}
