import type { Gate } from "../src/domain/gates.ts";
import type { Verdict } from "../src/generation/verify.ts";
import type { LlmClient } from "../src/llm/client.ts";
import { type ConfusionMatrix, confusionMatrix } from "./confusion.ts";
import {
  type Evaluation,
  type ExperimentResult,
  type ItemResult,
  repeatRuns,
  type Runner,
  runLocally,
} from "./experiment.ts";
import {
  type BatchInput,
  generatorExperiment,
  type GeneratorOutput,
  sectionBatches,
} from "./generator-experiment.ts";
import { outcomeOf } from "./review.ts";
import type { ErrorKind, Origin } from "./sets.ts";
import {
  catchRateByKind,
  deterministicLayer,
  type VerifierCase,
  verifierExperiment,
  verifierSets,
} from "./verifier-experiment.ts";

export type EvalInput = {
  client: LlmClient;
  model: string;
  timeoutMs: number;
  verifierTimeoutMs: number;
  /** The number of verifier runs. The output of a free model changes between two runs. */
  repeat: number;
  /** Runs only this experiment. The default is both. */
  only?: "generator" | "verifier" | undefined;
  /** The cases of the verifier experiment. The default is the complete set. */
  cases?: VerifierCase[];
  /** Runs the experiments. The default is the local loop. */
  run?: Runner;
};

export type ModelReport = Awaited<ReturnType<typeof evaluateModel>>;
export type GeneratorReport = NonNullable<ModelReport["generator"]>;
export type VerifierReport = NonNullable<ModelReport["verifier"]>;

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
  only,
  cases = verifierSets.complete,
  run = runLocally,
}: EvalInput) {
  let partial: string | null = null;
  let stopReason: string | null = null;

  let generator: GeneratorRun | null = null;
  if (only !== "verifier") {
    generator = await run(generatorExperiment({ client, generatorModels: [model], timeoutMs }));
    stopReason = generator.stopReason;
    if (stopReason !== null) {
      partial =
        `The generator experiment stopped at item ${generator.itemResults.length} of ` +
        `${sectionBatches.length}.${only ? "" : " The verifier experiment did not run."}`;
    }
  }

  const { finished, unfinished } = await repeatRuns(
    run,
    verifierExperiment({ client, models: [model], timeoutMs: verifierTimeoutMs }, cases),
    only === "generator" || partial !== null ? 0 : repeat,
  );
  if (unfinished) {
    stopReason = unfinished.stopReason;
    partial =
      `The verifier experiment stopped in run ${finished.length + 1} of ${repeat}, at item ` +
      `${unfinished.itemResults.length} of ${cases.length}.`;
  }

  return {
    model,
    /** Null for a complete report. */
    partial,
    /** The rate limit that made the report partial, with the text of the provider. */
    stopReason,
    /** Null if the command asked only for the other experiment. */
    generator: generator && describeGenerator(generator),
    verifier: only === "generator" ? null : describeVerifier(cases, finished, unfinished),
  };
}

type GeneratorRun = ExperimentResult<BatchInput, GeneratorOutput, null>;

function describeGenerator({ itemResults, runEvaluations }: GeneratorRun) {
  const batches = itemResults.map(({ output }) => output);
  const rejections = batches.flatMap((batch) => batch.rejections);
  const accepted = batches.flatMap((batch) => batch.accepted);
  const countGate = (gate: Gate) => rejections.filter((item) => item.gate === gate).length;
  return {
    evaluations: runEvaluations,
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
  };
}

function describeVerifier(
  cases: readonly VerifierCase[],
  finished: readonly VerifierRun[],
  unfinished: VerifierRun | null,
) {
  const runs = finished.map(describeRun);
  return {
    deterministicLayer,
    caseCount: cases.length,
    ranges: summarizeRuns(finished.map(({ runEvaluations }) => runEvaluations)),
    catchRateByKind: catchRateByKind(finished.flatMap(({ itemResults }) => itemResults)),
    ...compareRuns(finished.map(({ itemResults }) => itemResults)),
    runs,
    worstRun: worstRun(runs),
    /** The run in which the eval stopped. No range and no gate uses it. */
    unfinishedRun: unfinished && {
      items: unfinished.itemResults.length,
      ...describeRun(unfinished),
    },
  };
}

type VerifierRun = { itemResults: CaseResult[]; runEvaluations: Evaluation[] };

/** The class of a case is its correct answer: a wrong question or a good one. */
const CLASSES = ["wrong", "good"] as const;
export type QuestionClass = (typeof CLASSES)[number];

/**
 * The classes in which fewer than half of the cases got an answer. A rate skips a case without an
 * answer, so 1 answer of 12 can give a catch rate of 100%.
 */
export const unreliableClasses = <Class extends string>(
  classes: readonly Class[],
  matrix: ConfusionMatrix<Class>,
) =>
  classes.filter((name) => {
    const { accepted, rejected, "no answer": missing } = matrix[name];
    return accepted + rejected === 0 || accepted + rejected < missing;
  });

const describeRun = ({ runEvaluations, itemResults }: VerifierRun) => {
  const matrix = confusionMatrix(
    CLASSES,
    itemResults.map(({ item, output }) => ({
      class: item.expectedOutput === "disagrees" ? "wrong" : "good",
      outcome: outcomeOf(output.status),
    })),
  );
  return {
    evaluations: runEvaluations,
    matrix,
    unreliable: unreliableClasses(CLASSES, matrix),
    acceptedCritical: itemResults
      .filter(({ item, output }) => item.input.critical && output.status === "agrees")
      .map(({ item }) => item.input.id),
    // The IDs of the wrong verdicts show which case to study.
    wrongVerdicts: itemResults
      .filter(({ item, output }) => outcomeOf(output.status) !== outcomeOf(item.expectedOutput))
      .map(({ item, output }) => ({
        id: item.input.id,
        origin: item.input.origin,
        status: output.status,
        reason: output.reason,
      })),
  };
};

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
  { id: string; origin: Origin; errorKind?: ErrorKind | undefined; critical?: boolean },
  Pick<Verdict, "status" | "reason">,
  Verdict["status"]
>;

/**
 * Separates a model that changes its opinion from a model that sometimes gives no answer. One
 * case can be in both lists. Each run has the cases in one order.
 */
export function compareRuns<Expected>(
  runs: readonly {
    item: { input: { id: string }; expectedOutput: Expected };
    output: Pick<Verdict, "status">;
  }[][],
) {
  const cases = (runs[0] ?? []).map(({ item }, index) => ({
    id: item.input.id,
    expected: item.expectedOutput,
    verdicts: runs.map((results) => results[index]!.output.status),
  }));
  return {
    changedVerdicts: cases.filter(
      ({ verdicts }) => verdicts.includes("agrees") && verdicts.map(outcomeOf).includes("rejected"),
    ),
    casesWithOutage: cases.filter(({ verdicts }) => verdicts.includes("unavailable")),
  };
}
