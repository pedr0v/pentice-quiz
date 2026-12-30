import { createDuplicateGate, runDeterministicGates } from "../src/domain/gates.ts";
import type { Section } from "../src/domain/house-rules.ts";
import { type Question, toQuestion } from "../src/domain/question.ts";
import { seededRandom } from "../src/domain/random.ts";
import { loadSeedQuestions } from "../src/generation/seed-bank.ts";
import {
  type Verdict,
  type Verifier,
  type VerifierFinding,
  verifyQuestion,
} from "../src/generation/verify.ts";
import {
  callLatency,
  type Experiment,
  type Item,
  type ItemResult,
  mean,
  share,
} from "./experiment.ts";
import { outcomeOf } from "./review.ts";
import {
  ANNEX_BUILDINGS,
  annexHouseRules,
  annexMarkdown,
  type BadCase,
  badSet,
  contextTraps,
  ERROR_KINDS,
  type ErrorKind,
  type Origin,
  pairs,
} from "./sets.ts";

type Input = {
  id: string;
  origin: Origin;
  section: Section;
  question: Question;
  /** The ID of the hard case, only for a paired question. */
  pairOf?: string;
  /** What is wrong, only for a hard case. */
  errorKind?: ErrorKind | undefined;
  critical?: boolean;
};
export type VerifierCase = Item<Input, Expected>;
/** The verifier must agree with a good question and disagree with a bad one. */
type Expected = "agrees" | "disagrees";
type Result = ItemResult<Input, Verdict, Expected>;

// Each run of the eval must send the same prompts.
const random = seededRandom("verifier eval");

const badCases = [...badSet, ...contextTraps];

/** Gives no item if gates 1 to 3 reject the candidate. The verifier then never receives it. */
function toCase(
  { id, building, origin, candidate }: Pick<BadCase, "id" | "building" | "origin" | "candidate">,
  expectedOutput: Expected,
  marks: Pick<Input, "pairOf" | "errorKind" | "critical">,
): VerifierCase[] {
  const gates = runDeterministicGates(candidate, annexHouseRules(building).sections);
  if (!gates.ok) return [];
  const { section } = gates;
  const question = toQuestion(gates.candidate, section, random);
  return [{ input: { id, origin, section, question, ...marks }, expectedOutput }];
}

/** The bad cases that gates 1 to 3 do not detect. The verifier is the last protection. */
export const hardCasesOf = (cases: readonly BadCase[]): VerifierCase[] =>
  cases.flatMap((badCase) => {
    const { errorKind, critical = false } = badCase;
    return toCase(badCase, "disagrees", { errorKind, critical });
  });

const hardCases = hardCasesOf(badCases);

const hardIds = new Set(hardCases.map(({ input }) => input.id));

/** The verifier gets no bad case that gates 1 to 3 reject. Its pair is then only a good question. */
const pairedCases = pairs.flatMap((pair) =>
  toCase(pair, "agrees", hardIds.has(pair.pairOf) ? { pairOf: pair.pairOf } : {}),
);

/**
 * The other good questions are the reviewed seed bank. A seed question that repeats a paired question
 * of its building is out, because two copies of one question would count two times.
 */
const seedCases: VerifierCase[] = ANNEX_BUILDINGS.flatMap((building) => {
  const pairedIds = pairs.filter((pair) => pair.building === building).map(({ id }) => id);
  const duplicates = createDuplicateGate(
    pairedCases
      .filter(({ input }) => pairedIds.includes(input.id))
      .map(({ input }) => input.question),
  );
  return loadSeedQuestions(annexMarkdown(building), annexHouseRules(building), { random })
    .filter(({ question }) => duplicates.check(question) === null)
    .map(({ question, section }) => ({
      input: { id: `${building}: ${question.prompt}`, origin: "seed", section, question },
      expectedOutput: "agrees" as const,
    }));
});

/** The result of the deterministic layer. It needs no LLM. */
export const deterministicLayer = { badCases: badCases.length, undetected: hardCases.length };

/** The pairs find a weak verifier with few calls. */
export const verifierSets = {
  complete: [...hardCases, ...pairedCases, ...seedCases],
  pairs: [...hardCases, ...pairedCases],
} satisfies Record<string, VerifierCase[]>;

export function verifierExperiment(
  verifier: Verifier,
  cases: VerifierCase[],
): Experiment<Input, Verdict, Expected> {
  return {
    name: "verifier",
    data: cases,
    task: ({ input }) => verifyQuestion(verifier, input.section, input.question),
    evaluators: [verdictCorrect],
    runEvaluators: [
      catchRate,
      falseRejectionRate,
      pairAccuracy,
      callLatency("verifier"),
      findingRates,
      meanTokens,
      unansweredRate,
    ],
  };
}

async function verdictCorrect({
  output,
  expectedOutput,
}: {
  output: Verdict;
  expectedOutput: Expected;
}) {
  const value = outcomeOf(output.status) === outcomeOf(expectedOutput) ? 1 : 0;
  return { name: "verdict_correct", value, comment: output.reason };
}

type Verdicts = { itemResults: { output: Verdict }[] };

// The app rejects a question without a verdict. That is not a catch, so the rates skip it.
const answeredOnly = <Any extends Pick<Judged, "output">>(results: readonly Any[]) =>
  results.filter(({ output }) => output.status !== "unavailable");

type Judged = { item: { expectedOutput: string }; output: Pick<Verdict, "status"> };

const rejectionShare = (name: string, results: readonly Judged[], expected: Expected) => {
  const cases = answeredOnly(results).filter(({ item }) => item.expectedOutput === expected);
  // An answer that is not clear is a rejection too, as in production.
  const rejected = cases.filter(({ output }) => output.status !== "agrees");
  return share(name, rejected.length, cases.length);
};

async function catchRate({ itemResults }: { itemResults: Result[] }) {
  return rejectionShare("catch_rate", itemResults, "disagrees");
}

/**
 * One catch rate for each kind of error, over the verdicts of all runs. One kind has only some
 * cases, so its rate shows where to look and is no measure of the model.
 */
export function catchRateByKind(
  results: readonly (Judged & { item: { input: Pick<Input, "errorKind"> } })[],
) {
  return ERROR_KINDS.map((kind) => {
    const ofKind = results.filter(({ item }) => item.input.errorKind === kind);
    const [rate = null] = rejectionShare("catch_rate", ofKind, "disagrees");
    return { kind, rate };
  });
}

async function falseRejectionRate({ itemResults }: { itemResults: Result[] }) {
  return rejectionShare("false_rejection_rate", itemResults, "agrees");
}

/**
 * A model that rejects each question has a perfect catch rate, but no correct pair. A pair with a
 * missing verdict is not wrong, so it is a measure of its own.
 */
export async function pairAccuracy({ itemResults }: { itemResults: PairResult[] }) {
  const byId = new Map(itemResults.map((result) => [result.item.input.id, result]));
  const verdicts = itemResults
    .filter(({ item }) => item.input.pairOf !== undefined)
    .map((good) => ({ good, bad: byId.get(good.item.input.pairOf!) }));
  const complete = verdicts.filter(
    ({ good, bad }) =>
      bad !== undefined &&
      good.output.status !== "unavailable" &&
      bad.output.status !== "unavailable",
  );
  const correct = complete.filter(
    ({ good, bad }) => good.output.status === "agrees" && bad!.output.status !== "agrees",
  );
  return [
    ...share("pair_accuracy", correct.length, complete.length),
    ...share("pairs_without_verdict", verdicts.length - complete.length, verdicts.length),
  ];
}

type PairResult = {
  item: { input: Pick<Input, "id" | "pairOf"> };
  output: Pick<Verdict, "status">;
};

/** Each table has one row per finding. The text is the end of its label. */
export const FINDINGS = [
  ["with an invalid quote", "invalid_quote"],
  ["without a valid quote", "no_valid_quote"],
  ["with a decision that is not clear", "unclear_decision"],
] as const satisfies [string, VerifierFinding][];

/** An unclear decision rejects the question, and a missing quote can need one more call. */
export async function findingRates({
  itemResults,
}: {
  itemResults: { output: { calls: Verdict["calls"] } }[];
}) {
  const answers = itemResults
    .flatMap(({ output }) => output.calls)
    .filter(({ purpose, outcome }) => purpose === "verify" && outcome !== "error");
  return FINDINGS.flatMap(([, finding]) => {
    const found = answers.filter(({ findings }) => findings?.includes(finding));
    return share(`${finding}_rate`, found.length, answers.length);
  });
}

/** One question can need a repair call or a second call, so the calls add up. */
export async function meanTokens({ itemResults }: Verdicts) {
  const tokens = answeredOnly(itemResults).map(({ output }) =>
    output.calls.reduce((sum, call) => sum + call.promptTokens + call.completionTokens, 0),
  );
  return mean("mean_tokens", tokens);
}

/** The other rates mean nothing if the model answered only some cases. */
export async function unansweredRate({ itemResults }: Verdicts) {
  const missing = itemResults.length - answeredOnly(itemResults).length;
  return share("unanswered_rate", missing, itemResults.length);
}
