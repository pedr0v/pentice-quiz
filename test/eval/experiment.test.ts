import { describe, expect, test } from "vitest";
import { type Experiment, langfuseRunner, runLocally } from "../../eval/experiment.ts";
import { langfuseFor, startLangfuseServer } from "../support/langfuse-server.ts";

type Output = { isRateLimited: boolean };

/** One item per character. "x" is an item with only HTTP 429, "." is an item with an answer. */
function experimentOf(items: string) {
  const started: number[] = [];
  const experiment: Experiment<number, Output, null> = {
    name: "test",
    data: [...items].map((_, input) => ({ input, expectedOutput: null })),
    async task({ input }) {
      started.push(input);
      return { isRateLimited: items[input] === "x" };
    },
    evaluators: [],
    runEvaluators: [async ({ itemResults }) => ({ name: "items", value: itemResults.length })],
  };
  return { experiment, started };
}

const langfuse = async () =>
  langfuseRunner(langfuseFor((await startLangfuseServer()).url).client, run);
const run = { runName: "run", metadata: {} };

describe.each([
  ["the local loop", async () => runLocally],
  ["Langfuse", langfuse],
])("the rate limit in %s", (_, createRunner) => {
  test("3 consecutive limited items stop the experiment", async () => {
    const runner = await createRunner();
    const { experiment, started } = experimentOf(".xxx...");
    await expect(runner(experiment)).rejects.toThrow("3 consecutive items got only HTTP 429");
    expect(started).toEqual([0, 1, 2, 3]);
  });

  test("2 consecutive limited items do not stop it", async () => {
    const runner = await createRunner();
    const { experiment } = experimentOf("xx.xx.");
    expect((await runner(experiment)).itemResults).toHaveLength(6);
  });
});

test("Langfuse gets no rate of a stopped run", async () => {
  const server = await startLangfuseServer();
  const { client, stop } = langfuseFor(server.url);
  const runner = langfuseRunner(client, run);
  await expect(runner(experimentOf(".xxx.").experiment)).rejects.toThrow("The eval stopped");
  await runner(experimentOf("...").experiment);
  await stop();
  expect(server.scores().map(({ name, value }) => [name, value])).toEqual([["items", 3]]);
});
