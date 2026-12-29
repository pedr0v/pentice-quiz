import { runDeterministicGates } from "../src/domain/gates.ts";
import type { Section } from "../src/domain/house-rules.ts";
import { type Question, toQuestion } from "../src/domain/question.ts";
import { seededRandom } from "../src/domain/random.ts";
import { loadSeedQuestions } from "../src/generation/seed-bank.ts";
import { type Verdict, type Verifier, verifyQuestion } from "../src/generation/verify.ts";
import { type Experiment, type Item, type ItemResult, mean, share } from "./experiment.ts";
import { ANNEX_BUILDINGS, annexHouseRules, annexMarkdown, badSet, contextTraps } from "./sets.ts";

type Input = { id: string; section: Section; question: Question };
/** The verifier must agree with a good question and disagree with a bad one. */
type Expected = "agrees" | "disagrees";
type Result = ItemResult<Input, Verdict, Expected>;

// Each run of the eval must send the same prompts.
const random = seededRandom("verifier eval");

const badCases = [...badSet, ...contextTraps];

/** The bad cases that gates 1 to 3 do not detect. The verifier is the last protection. */
const undetectedCases: Item<Input, Expected>[] = badCases.flatMap(({ id, building, candidate }) => {
  const gates = runDeterministicGates(candidate, annexHouseRules(building).sections);
  if (!gates.ok) return [];
  const question = toQuestion(gates.candidate, gates.section, random);
  const input = { id, section: gates.section, question };
  return [{ input, expectedOutput: "disagrees" as const }];
});

/** The good set is the reviewed seed bank. */
const goodCases: Item<Input, Expected>[] = ANNEX_BUILDINGS.flatMap((building) =>
  loadSeedQuestions(annexMarkdown(building), annexHouseRules(building), { random }).map(
    ({ question, section }) => ({
      input: { id: `${building}: ${question.prompt}`, section, question },
      expectedOutput: "agrees" as const,
    }),
  ),
);

/** The result of the deterministic layer. It needs no LLM. */
export const deterministicLayer = { badCases: badCases.length, undetected: undetectedCases.length };

export const verifierCaseCount = undetectedCases.length + goodCases.length;

export function verifierExperiment(verifier: Verifier): Experiment<Input, Verdict, Expected> {
  return {
    name: "verifier",
    data: [...undetectedCases, ...goodCases],
    task: ({ input }) => verifyQuestion(verifier, input.section, input.question),
    evaluators: [verdictCorrect],
    runEvaluators: [catchRate, falseRejectionRate, meanLatency, meanTokens, unansweredRate],
  };
}

async function verdictCorrect({
  output,
  expectedOutput,
}: {
  output: Verdict;
  expectedOutput: Expected;
}) {
  const value = output.status === expectedOutput ? 1 : 0;
  return { name: "verdict_correct", value, comment: output.reason };
}

// The app rejects a question without a verdict. That is not a catch, so the rates skip it.
const answeredOnly = (results: Result[]) =>
  results.filter(({ output }) => output.status !== "unavailable");

const rejectionShare = (name: string, results: Result[], expected: Expected) => {
  const cases = answeredOnly(results).filter(({ item }) => item.expectedOutput === expected);
  const rejected = cases.filter(({ output }) => output.status === "disagrees");
  return share(name, rejected.length, cases.length);
};

async function catchRate({ itemResults }: { itemResults: Result[] }) {
  return rejectionShare("catch_rate", itemResults, "disagrees");
}

async function falseRejectionRate({ itemResults }: { itemResults: Result[] }) {
  return rejectionShare("false_rejection_rate", itemResults, "agrees");
}

/** One question can need a repair call or a second call, so the calls add up. */
const sumPerQuestion = (results: Result[], measure: (call: Verdict["calls"][number]) => number) =>
  answeredOnly(results).map(({ output }) =>
    output.calls.reduce((sum, call) => sum + measure(call), 0),
  );

async function meanLatency({ itemResults }: { itemResults: Result[] }) {
  return mean(
    "mean_latency_ms",
    sumPerQuestion(itemResults, ({ latencyMs }) => latencyMs),
  );
}

async function meanTokens({ itemResults }: { itemResults: Result[] }) {
  return mean(
    "mean_tokens",
    sumPerQuestion(itemResults, (call) => call.promptTokens + call.completionTokens),
  );
}

/** The other rates mean nothing if the model answered only some cases. */
async function unansweredRate({ itemResults }: { itemResults: Result[] }) {
  const missing = itemResults.length - answeredOnly(itemResults).length;
  return share("unanswered_rate", missing, itemResults.length);
}
