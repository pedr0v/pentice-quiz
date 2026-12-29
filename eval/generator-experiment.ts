import { createDuplicateGate, type Gate, runDeterministicGates } from "../src/domain/gates.ts";
import type { Section } from "../src/domain/house-rules.ts";
import { secureRandom } from "../src/domain/random.ts";
import { toQuestion } from "../src/domain/question.ts";
import { type AcceptedQuestion, askForCandidates, type Llm } from "../src/generation/generate.ts";
import { GENERATION_STRATEGIES, type GenerationBatch } from "../src/generation/strategies.ts";
import type { LlmCall } from "../src/llm/ask.ts";
import { type Experiment, type ItemResult, share } from "./experiment.ts";
import { ANNEX_BUILDINGS, annexHouseRules } from "./sets.ts";

type Input = { id: string; batch: GenerationBatch; sections: Section[] };
type Output = {
  accepted: AcceptedQuestion[];
  rejections: { gate: Gate; reason: string }[];
  error: string | null;
  calls: LlmCall[];
  isRateLimited: boolean;
};
type Result = ItemResult<Input, Output, null>;

/** One item per section batch. A generated question has no expected output. */
const data = ANNEX_BUILDINGS.flatMap((building) => {
  const rules = annexHouseRules(building);
  return GENERATION_STRATEGIES.by_section({ rules, bank: [], missed: [] }).map((batch, index) => ({
    input: { id: `${building}: batch ${index + 1}`, batch, sections: rules.sections },
    expectedOutput: null,
  }));
});

/** The generator plus gates 1 to 4. The verifier has its own experiment. */
export function generatorExperiment(
  llm: Omit<Llm, "verifierModels">,
): Experiment<Input, Output, null> {
  return {
    name: "generator",
    data,
    async task({ input: { batch, sections } }) {
      const answer = await askForCandidates(llm, batch);
      const output: Output = {
        accepted: [],
        rejections: [],
        error: answer.ok ? null : answer.error,
        calls: answer.calls,
        isRateLimited: !answer.ok && answer.isRateLimited,
      };
      const duplicates = createDuplicateGate([]);
      for (const candidate of answer.ok ? answer.value : []) {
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
    evaluators: [validJson, acceptanceRate],
    runEvaluators: [validJsonRate, sectionCoverage, multipleAnswerShare],
  };
}

/** The share of outputs with valid JSON. An HTTP error or a timeout is not an output. */
function validOutputs(name: string, calls: LlmCall[]) {
  const outputs = calls.filter(({ outcome }) => outcome !== "error");
  return share(name, outputs.filter(({ outcome }) => outcome === "ok").length, outputs.length);
}

async function validJson({ output }: { output: Output }) {
  return validOutputs("valid_json", output.calls);
}

async function acceptanceRate({ output: { accepted, rejections } }: { output: Output }) {
  return share("acceptance_rate", accepted.length, accepted.length + rejections.length);
}

async function validJsonRate({ itemResults }: { itemResults: Result[] }) {
  return validOutputs(
    "valid_json_rate",
    itemResults.flatMap(({ output }) => output.calls),
  );
}

async function sectionCoverage({ itemResults }: { itemResults: Result[] }) {
  // The batches of one building have different sections, so the counts add up.
  const covered = itemResults.map(
    ({ output }) => new Set(output.accepted.map(({ section }) => section.name)).size,
  );
  const total = itemResults.map(({ item }) => item.input.batch.passages.length);
  const sum = (values: number[]) => values.reduce((result, value) => result + value, 0);
  return share("section_coverage", sum(covered), sum(total));
}

async function multipleAnswerShare({ itemResults }: { itemResults: Result[] }) {
  const accepted = itemResults.flatMap(({ output }) => output.accepted);
  const multiple = accepted.filter(({ question }) => question.correctOptionIds.length > 1);
  return share("multiple_answer_share", multiple.length, accepted.length);
}
