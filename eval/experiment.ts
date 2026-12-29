import type { ExperimentParams, LangfuseClient } from "@langfuse/client";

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

/** Each task reports if all its models gave HTTP 429, so the runner knows when to stop. */
type TaskOutput = { isRateLimited: boolean };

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
};

/** `repeat` is the number of the run, from 1, for an experiment that runs more than one time. */
export type Runner = <Input, Output extends TaskOutput, Expected>(
  experiment: Experiment<Input, Output, Expected>,
  repeat?: number,
) => Promise<ExperimentResult<Input, Output, Expected>>;

const MAX_LIMITED_ITEMS = 3;

/**
 * Stops an experiment after 3 consecutive items with only HTTP 429. The daily limit is then the
 * probable reason, and each other item would only wait and give no data.
 */
function stopOnRateLimit<Input, Output extends TaskOutput>(task: (item: Input) => Promise<Output>) {
  let limitedItems = 0;
  const isStopped = () => limitedItems >= MAX_LIMITED_ITEMS;
  const error = () =>
    new Error(
      `The eval stopped: ${MAX_LIMITED_ITEMS} consecutive items got only HTTP 429 from each model. ` +
        "The daily limit is the probable reason. The finished result files stay in eval/results/.",
    );
  return {
    isStopped,
    error,
    async task(item: Input): Promise<Output> {
      // Langfuse catches the error and sends the next item. That item must not call a model.
      if (isStopped()) throw error();
      const output = await task(item);
      limitedItems = output.isRateLimited ? limitedItems + 1 : 0;
      if (isStopped()) throw error();
      return output;
    },
  };
}

/** Runs the items one after the other. The LLM client respects the rate limit. */
export const runLocally: Runner = async <Input, Output extends TaskOutput, Expected>({
  data,
  task,
  evaluators,
  runEvaluators,
}: Experiment<Input, Output, Expected>) => {
  const itemResults: ItemResult<Input, Output, Expected>[] = [];
  const guard = stopOnRateLimit(task);
  for (const item of data) {
    const output = await guard.task(item);
    const evaluations = await Promise.all(evaluators.map((run) => run({ ...item, output })));
    itemResults.push({ item, output, evaluations: evaluations.flat() });
  }
  const runEvaluations = await Promise.all(runEvaluators.map((run) => run({ itemResults })));
  return { itemResults, runEvaluations: runEvaluations.flat() };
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
            guard.isStopped() ? [] : evaluate(params),
      ),
      maxConcurrency: 1, // The default is 50. Free models do not permit that.
    } as ExperimentParams);
    if (guard.isStopped()) throw guard.error();
    // The SDK only logs a task that throws, and continues without its item.
    if (result.itemResults.length !== experiment.data.length) {
      throw new Error(`The experiment ${experiment.name} lost an item. Read the log above.`);
    }
    return result as ExperimentResult<Input, Output, Expected>;
  };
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

export const formatPercent = (value: number) => `${Math.round(value * 100)}%`;

/** For example "83% (10/12)". */
export const formatShare = ({ value, comment }: Evaluation) =>
  `${formatPercent(value)} (${comment})`;
