import { describe, expect, test } from "vitest";
import { type Experiment, langfuseRunner, runLocally } from "../../eval/experiment.ts";
import { langfuseFor, startLangfuseServer } from "../support/langfuse-server.ts";

type Output = {
  isRateLimited: boolean;
  calls: { model: string; outcome: "ok" | "error"; error?: string }[];
};

const OUTPUTS: Record<string, Output> = {
  ".": { isRateLimited: false, calls: [{ model: "a", outcome: "ok" }] },
  // The daily limit: no call succeeded.
  x: {
    isRateLimited: true,
    calls: [{ model: "a", outcome: "error", error: "429 Upstream limit" }],
  },
  // A limit per minute: the generator answered, and then the verifier got HTTP 429.
  m: {
    isRateLimited: true,
    calls: [
      { model: "a", outcome: "ok" },
      { model: "a", outcome: "error", error: "429 Upstream limit" },
    ],
  },
};

/** One item per character of `items`. */
function experimentOf(items: string) {
  const started: number[] = [];
  const experiment: Experiment<number, Output, null> = {
    name: "test",
    data: [...items].map((_, input) => ({ input, expectedOutput: null })),
    async task({ input }) {
      started.push(input);
      return OUTPUTS[items[input]!]!;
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
    const { itemResults, runEvaluations, stopReason } = await runner(experiment);
    expect(started).toEqual([0, 1, 2, 3]);
    // The result keeps the items before the stop.
    expect(stopReason).toContain("- a: 429 Upstream limit");
    expect(itemResults.map(({ item }) => item.input)).toEqual([0, 1, 2, 3]);
    expect(runEvaluations).toEqual([{ name: "items", value: 4 }]);
  });

  test("the stop message has the last error of each model", async () => {
    const runner = await createRunner();
    let calls = 0;
    const limited = (): Output => ({
      isRateLimited: true,
      calls: ["a", "b"].map((model) => ({ model, outcome: "error", error: `error ${++calls}` })),
    });
    const { experiment } = experimentOf("xxx");
    const { stopReason } = await runner({ ...experiment, task: async () => limited() });
    expect(stopReason!.split("\n").slice(1)).toEqual(["- a: error 5", "- b: error 6"]);
  });

  test("the stop also counts the last item", async () => {
    const runner = await createRunner();
    expect((await runner(experimentOf("..xxx").experiment)).stopReason).not.toBeNull();
  });

  test("an item with one successful call is not the daily limit", async () => {
    const runner = await createRunner();
    const { itemResults, stopReason } = await runner(experimentOf("mmmmxxm").experiment);
    expect(itemResults).toHaveLength(7);
    expect(stopReason).toBeNull();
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
  expect((await runner(experimentOf(".xxx.").experiment)).stopReason).not.toBeNull();
  await runner(experimentOf("...").experiment);
  await stop();
  expect(server.scores().map(({ name, value }) => [name, value])).toEqual([["items", 3]]);
});
