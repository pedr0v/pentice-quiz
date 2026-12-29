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

export type Runner = <Input, Output, Expected>(
  experiment: Experiment<Input, Output, Expected>,
) => Promise<ExperimentResult<Input, Output, Expected>>;

/** Runs the items one after the other. The LLM client respects the rate limit. */
export const runLocally: Runner = async <Input, Output, Expected>({
  data,
  task,
  evaluators,
  runEvaluators,
}: Experiment<Input, Output, Expected>) => {
  const itemResults: ItemResult<Input, Output, Expected>[] = [];
  for (const item of data) {
    const output = await task(item);
    const evaluations = await Promise.all(evaluators.map((run) => run({ ...item, output })));
    itemResults.push({ item, output, evaluations: evaluations.flat() });
  }
  const runEvaluations = await Promise.all(runEvaluators.map((run) => run({ itemResults })));
  return { itemResults, runEvaluations: runEvaluations.flat() };
};

/** Records the experiment in Langfuse. The result is the same as the one of the local loop. */
export function langfuseRunner(
  langfuse: LangfuseClient,
  run: { runName: string; metadata: Record<string, string> },
): Runner {
  return async <Input, Output, Expected>(experiment: Experiment<Input, Output, Expected>) => {
    // The types of the SDK also permit a hosted dataset with untyped items. This data is local.
    const result = await langfuse.experiment.run({
      ...experiment,
      ...run,
      maxConcurrency: 1, // The default is 50. Free models do not permit that.
    } as ExperimentParams);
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
