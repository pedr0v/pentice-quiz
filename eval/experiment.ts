import { setTimeout as sleep } from "node:timers/promises";

/*
 * An experiment is data, one task and plain evaluator functions.
 * The shapes are the ones of `experiment.run` in the Langfuse SDK, so the same functions
 * can run there later.
 */

export type Item<Input, Expected> = { input: Input; expectedOutput: Expected };

export type Evaluation = { name: string; value: number; comment?: string };

export type ItemResult<Input, Output, Expected> = Item<Input, Expected> & {
  output: Output;
  evaluations: Evaluation[];
};

/** An empty list means that there is no data for the measure. */
type Evaluations = Promise<Evaluation | Evaluation[]>;

export type Experiment<Input, Output, Expected> = {
  data: Item<Input, Expected>[];
  task: (item: Item<Input, Expected>) => Promise<Output>;
  /** Each function measures one item. */
  evaluators: ((params: Item<Input, Expected> & { output: Output }) => Evaluations)[];
  /** Each function measures the complete run. */
  runEvaluators: ((params: {
    itemResults: ItemResult<Input, Output, Expected>[];
  }) => Evaluations)[];
};

/** Runs the items one after the other. The pause respects the rate limit of free models. */
export async function runLocally<Input, Output, Expected>(
  { data, task, evaluators, runEvaluators }: Experiment<Input, Output, Expected>,
  pauseMs: number,
) {
  const itemResults: ItemResult<Input, Output, Expected>[] = [];
  for (const item of data) {
    const output = await task(item);
    const evaluations = await Promise.all(evaluators.map((run) => run({ ...item, output })));
    itemResults.push({ ...item, output, evaluations: evaluations.flat() });
    await sleep(pauseMs);
  }
  const runEvaluations = await Promise.all(runEvaluators.map((run) => run({ itemResults })));
  return { itemResults, runEvaluations: runEvaluations.flat() };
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
