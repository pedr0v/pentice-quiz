import type { ExperimentParams, LangfuseClient } from "@langfuse/client";
import type { LlmCall } from "../src/llm/ask.ts";

/*
 * An experiment is data, one task and plain evaluator functions.
 * The shapes are the ones of `experiment.run` in the Langfuse SDK. The same functions run in
 * Langfuse if the keys exist, and in a local loop if they do not.
 */

export type Item<Input, Expected> = { input: Input; expectedOutput: Expected };

export type Evaluation = { name: string; value: number; comment?: string };

export type ItemResult<Input, Output, Expected> = {
  item: Item<Input, Expected>;
  output: Output;
  evaluations: Evaluation[];
};

/** An empty list means that there is no data for the measure. */
type Evaluations = Promise<Evaluation | Evaluation[]>;

/** The runner reads these fields to find a rate limit that does not end. */
type TaskOutput = {
  isRateLimited: boolean;
  calls: readonly Pick<LlmCall, "model" | "outcome" | "error">[];
};

export type Experiment<Input, Output, Expected> = {
  name: string;
  data: Item<Input, Expected>[];
  task: (item: Item<Input, Expected>) => Promise<Output>;
  /** Each function measures one item. */
  evaluators: ((params: Item<Input, Expected> & { output: Output }) => Evaluations)[];
  /** Each function measures the complete run. */
  runEvaluators: ((params: {
    itemResults: ItemResult<Input, Output, Expected>[];
  }) => Evaluations)[];
};

export type ExperimentResult<Input, Output, Expected> = {
  itemResults: ItemResult<Input, Output, Expected>[];
  runEvaluations: Evaluation[];
  /** The text about the rate limit that stopped the run, or null. A stopped run has only some items. */
  stopReason: string | null;
};

/** `repeat` is the number of the run, from 1, for an experiment that runs more than one time. */
export type Runner = <Input, Output extends TaskOutput, Expected>(
  experiment: Experiment<Input, Output, Expected>,
  repeat?: number,
) => Promise<ExperimentResult<Input, Output, Expected>>;

const MAX_LIMITED_ITEMS = 3;

/** Each error has the text of the provider, so the person can see which limit it is. */
const describeStop = (errors: ReadonlyMap<string, string>) =>
  [
    `For ${MAX_LIMITED_ITEMS} consecutive items, no LLM call gave an output, and at least one model ` +
      "gave HTTP 429. Possible reasons are a limit of the provider of a free model, the limit per " +
      "minute and the daily limit of the account. The last error of each model:",
    ...[...errors].map(([model, error]) => `- ${model}: ${error}`),
  ].join("\n");

/** Without this stop, each other item would only wait and give no data. */
function stopOnRateLimit<Input, Output extends TaskOutput>(task: (item: Input) => Promise<Output>) {
  let limitedItems = 0;
  const lastErrors = new Map<string, string>();
  const stopReason = () => (limitedItems >= MAX_LIMITED_ITEMS ? describeStop(lastErrors) : null);
  return {
    stopReason,
    async task(item: Input): Promise<Output> {
      // Langfuse catches the error and sends the next item. That item must not call a model.
      const reason = stopReason();
      if (reason !== null) throw new Error(reason);
      const output = await task(item);
      // A limit per minute can stop a pipeline batch after some answers. That is no daily limit.
      const hasAnswer = output.calls.some(({ outcome }) => outcome !== "error");
      limitedItems = output.isRateLimited && !hasAnswer ? limitedItems + 1 : 0;
      for (const { model, error } of output.calls) if (error) lastErrors.set(model, error);
      return output;
    },
  };
}

async function evaluateRun<Input, Output, Expected>(
  { runEvaluators }: Experiment<Input, Output, Expected>,
  itemResults: ItemResult<Input, Output, Expected>[],
): Promise<Evaluation[]> {
  return (await Promise.all(runEvaluators.map((evaluate) => evaluate({ itemResults })))).flat();
}

/** Runs the items one after the other. The LLM client respects the rate limit. */
export const runLocally: Runner = async <Input, Output extends TaskOutput, Expected>(
  experiment: Experiment<Input, Output, Expected>,
) => {
  const itemResults: ItemResult<Input, Output, Expected>[] = [];
  const guard = stopOnRateLimit(experiment.task);
  for (const item of experiment.data) {
    if (guard.stopReason() !== null) break;
    const output = await guard.task(item);
    const evaluations = await Promise.all(
      experiment.evaluators.map((evaluate) => evaluate({ ...item, output })),
    );
    itemResults.push({ item, output, evaluations: evaluations.flat() });
  }
  const runEvaluations = await evaluateRun(experiment, itemResults);
  return { itemResults, runEvaluations, stopReason: guard.stopReason() };
};

/** Records each run of an experiment in Langfuse. The result is the same as the one of the local loop. */
export function langfuseRunner(
  langfuse: LangfuseClient,
  run: { runName: string; metadata: Record<string, string> },
): Runner {
  return async <Input, Output extends TaskOutput, Expected>(
    experiment: Experiment<Input, Output, Expected>,
    repeat?: number,
  ) => {
    const guard = stopOnRateLimit(experiment.task);
    // The types of the SDK also permit a hosted dataset with untyped items. This data is local.
    const result = await langfuse.experiment.run({
      ...experiment,
      ...run,
      ...(repeat === undefined ? {} : { runName: `${run.runName} #${repeat}` }),
      task: guard.task,
      // Langfuse must not get a rate of a run that has only some of its items.
      runEvaluators: experiment.runEvaluators.map(
        (evaluate): typeof evaluate =>
          async (params) =>
            guard.stopReason() !== null ? [] : evaluate(params),
      ),
      maxConcurrency: 1, // The default is 50. Free models do not permit that.
    } as ExperimentParams);
    const { itemResults } = result as Pick<
      ExperimentResult<Input, Output, Expected>,
      "itemResults"
    >;
    const stopReason = guard.stopReason();
    if (stopReason !== null) {
      const runEvaluations = await evaluateRun(experiment, itemResults);
      return { itemResults, runEvaluations, stopReason };
    }
    // The SDK only logs a task that throws, and continues without its item.
    if (itemResults.length !== experiment.data.length) {
      throw new Error(`The experiment ${experiment.name} lost an item. Read the log above.`);
    }
    return { itemResults, runEvaluations: result.runEvaluations as Evaluation[], stopReason: null };
  };
}

/** Runs one experiment some times. A rate limit that does not end stops all of them. */
export async function repeatRuns<Input, Output extends TaskOutput, Expected>(
  run: Runner,
  experiment: Experiment<Input, Output, Expected>,
  repeat: number,
) {
  const finished: ExperimentResult<Input, Output, Expected>[] = [];
  for (let number = 1; number <= repeat; number++) {
    const result = await run(experiment, number);
    if (result.stopReason !== null) return { finished, unfinished: result };
    finished.push(result);
  }
  return { finished, unfinished: null };
}

/** A share with its counts in the comment. No data gives no evaluation. */
export function share(name: string, part: number, total: number): Evaluation[] {
  return total === 0 ? [] : [{ name, value: part / total, comment: `${part}/${total}` }];
}

export function mean(name: string, values: readonly number[]): Evaluation[] {
  if (values.length === 0) return [];
  const sum = values.reduce((total, value) => total + value, 0);
  return [{ name, value: Math.round(sum / values.length), comment: `${values.length} values` }];
}

const maximum = (name: string, values: readonly number[]): Evaluation[] =>
  values.length === 0
    ? []
    : [{ name, value: Math.max(...values), comment: `${values.length} values` }];

type WithCalls = { itemResults: readonly { output: { calls: readonly LlmCall[] } }[] };

/**
 * An operator compares the maximum with the timeout of one call. A call without an output does not show
 * the time that the model needs, so a call that reached the timeout is in a rate of its own.
 */
export const callLatency =
  (agent: "generator" | "verifier") =>
  async ({ itemResults }: WithCalls): Promise<Evaluation[]> => {
    const purpose = agent === "generator" ? "generate" : "verify";
    const calls = itemResults
      .flatMap(({ output }) => output.calls)
      .filter((call) => call.purpose === purpose);
    const latencies = calls
      .filter(({ outcome }) => outcome !== "error")
      .map(({ latencyMs }) => latencyMs);
    const timeouts = calls.filter(({ isTimeout }) => isTimeout);
    return [
      ...mean(`${agent}_mean_latency_ms`, latencies),
      ...maximum(`${agent}_max_latency_ms`, latencies),
      ...share(`${agent}_timeout_rate`, timeouts.length, calls.length),
    ];
  };

export const formatPercent = (value: number) => `${Math.round(value * 100)}%`;

/** For example "83% (10/12)". */
export const formatShare = ({ value, comment }: Evaluation) =>
  `${formatPercent(value)} (${comment})`;
