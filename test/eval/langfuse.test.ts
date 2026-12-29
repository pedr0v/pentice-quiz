import { expect, test } from "vitest";
import { langfuseRunner } from "../../eval/experiment.ts";
import { evaluateModel, formatReports, gateFailures } from "../../eval/report.ts";
import { ANNEX_BUILDINGS, annexMarkdown } from "../../eval/sets.ts";
import { promptHash } from "../../eval/version.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import {
  asksFor,
  fakeClient,
  honestVerdict,
  isVerifierRequest,
  lastMessage,
} from "../support/fake-llm.ts";
import { langfuseFor, startLangfuseServer } from "../support/langfuse-server.ts";

const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(annexMarkdown(building)) as Candidate[],
);

/** Finds no support for a bad case, and rejects some good questions. */
function client() {
  const running = { now: 0, max: 0 };
  const fake = fakeClient((request) => {
    if (!isVerifierRequest(request)) {
      return JSON.stringify({
        questions: seeds.filter(({ section }) => asksFor(request, section)),
      });
    }
    const isGood = seeds.some(({ prompt }) => lastMessage(request).includes(`: ${prompt}\n`));
    if (!isGood || lastMessage(request).includes("check-in")) return '{"supported": []}';
    try {
      return honestVerdict(request, seeds);
    } catch {
      return '{"supported": []}'; // A bad case with the prompt of a good question
    }
  });
  const { complete } = fake;
  fake.complete = async (request) => {
    running.max = Math.max(running.max, ++running.now);
    await new Promise(setImmediate);
    return complete(request).finally(() => running.now--);
  };
  return Object.assign(fake, { running });
}

/** The latency is a real measurement, so it can be different between two runs. */
const withoutLatency = (value: unknown) =>
  JSON.stringify(value).replace(/\{"name":"mean_latency_ms"[^}]*\}/g, '"latency"');

test("the experiment in Langfuse gives the same report as the local loop", async () => {
  const local = await evaluateModel({ client: client(), model: "m", timeoutMs: 1000 });

  const server = await startLangfuseServer();
  const langfuse = langfuseFor(server.url);
  const recorded = client();
  const metadata = { generatorModel: "m", verifierModel: "m", promptHash: promptHash() };
  const report = await evaluateModel({
    client: recorded,
    model: "m",
    timeoutMs: 1000,
    run: langfuseRunner(langfuse.client, { runName: "m @ abc1234", metadata }),
  });
  await langfuse.stop();

  expect(withoutLatency(report)).toBe(withoutLatency(local));
  const table = (value: typeof report) => formatReports([value]).replace(/\| \d+ ms \|/, "");
  expect(table(report)).toBe(table(local));
  expect(recorded.running.max).toBe(1);

  const items = server.spans().filter(({ name }) => name === "experiment-item-run");
  expect(items).toHaveLength(57);
  expect(JSON.stringify(items[0]!.attributes)).toContain("m @ abc1234");
  expect(JSON.stringify(items[0]!.attributes)).toContain(metadata.promptHash);
  const scores = server.scores();
  const runScores = scores.filter(({ datasetRunId }) => datasetRunId !== undefined);
  expect(runScores.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["catch_rate", "false_rejection_rate", "section_coverage"]),
  );
  expect(scores.filter(({ name }) => name === "verdict_correct")).toHaveLength(51);
});

test("the hash of the prompts does not change between two calls", () => {
  expect(promptHash()).toBe(promptHash());
  expect(promptHash()).toMatch(/^[0-9a-f]{12}$/);
});

test("the gate names each rate outside the limits", async () => {
  const report = await evaluateModel({ client: client(), model: "m", timeoutMs: 1000 });
  expect(gateFailures(report, { minCatchRate: 0.5, maxFalseRejection: 1 })).toEqual([]);
  expect(gateFailures(report, { minCatchRate: 0.5, maxFalseRejection: 0 })).toEqual([
    expect.stringMatching(/^m: false_rejection_rate is 0\.\d+, maximum 0$/),
  ]);
});

test("a model that never answers does not pass the gate", async () => {
  const silent = fakeClient(() => new Error("429 rate limit"));
  const report = await evaluateModel({ client: silent, model: "m", timeoutMs: 1000 });
  expect(gateFailures(report, { minCatchRate: 0, maxFalseRejection: 1 })).toEqual([
    "m: catch_rate is unknown, minimum 0",
    "m: false_rejection_rate is unknown, maximum 1",
  ]);
});
