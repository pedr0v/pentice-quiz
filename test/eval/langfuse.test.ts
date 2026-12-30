import { expect, test } from "vitest";
import { langfuseRunner } from "../../eval/experiment.ts";
import { formatReports } from "../../eval/model-table.ts";
import { evaluateModel } from "../../eval/report.ts";
import { ANNEX_BUILDINGS, annexMarkdown, pairs } from "../../eval/sets.ts";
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

const goodQuestions = [...seeds, ...pairs.map(({ candidate }) => candidate as Candidate)];

/** Finds no support for a bad case, and rejects some good questions. */
function client() {
  const running = { now: 0, max: 0 };
  const fake = fakeClient((request) => {
    if (!isVerifierRequest(request)) {
      return JSON.stringify({
        questions: seeds.filter(({ section }) => asksFor(request, section)),
      });
    }
    const isGood = goodQuestions.some(({ prompt }) =>
      lastMessage(request).includes(`: ${prompt}\n`),
    );
    if (!isGood || lastMessage(request).includes("check-in")) return '{"supported": []}';
    try {
      return honestVerdict(request, goodQuestions);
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
  JSON.stringify(value)
    .replace(/\{"name":"verifier_(?:mean|max)_latency_ms","mean".*?\]\}/g, '"latency"')
    .replace(/\{"name":"(?:generator|verifier)_(?:mean|max)_latency_ms"[^}]*\}/g, '"latency"');

test("the experiment in Langfuse gives the same report as the local loop", async () => {
  const local = await evaluateModel({
    client: client(),
    model: "m",
    timeoutMs: 1000,
    verifierTimeoutMs: 1000,
    repeat: 2,
  });

  const server = await startLangfuseServer();
  const langfuse = langfuseFor(server.url);
  const recorded = client();
  const metadata = { generatorModel: "m", verifierModel: "m", promptHash: promptHash() };
  const report = await evaluateModel({
    client: recorded,
    model: "m",
    timeoutMs: 1000,
    verifierTimeoutMs: 1000,
    repeat: 2,
    run: langfuseRunner(langfuse.client, { runName: "m @ abc1234", metadata }),
  });
  await langfuse.stop();

  expect(withoutLatency(report)).toBe(withoutLatency(local));
  const table = (value: typeof report) => formatReports([value]).replaceAll(/\| \d+ ms \|/g, "");
  expect(table(report)).toBe(table(local));
  expect(recorded.running.max).toBe(1);

  const items = server.spans().filter(({ name }) => name === "experiment-item-run");
  expect(items).toHaveLength(6 + 2 * 107);
  expect(JSON.stringify(items[0]!.attributes)).toContain("m @ abc1234");
  expect(JSON.stringify(items[0]!.attributes)).toContain(metadata.promptHash);
  // Each repeat is one run with its number in the name.
  const itemsOf = (runName: string) =>
    items.filter(({ attributes }) => JSON.stringify(attributes).includes(`"${runName}"`));
  expect(itemsOf("m @ abc1234")).toHaveLength(6);
  expect(itemsOf("m @ abc1234 #1")).toHaveLength(107);
  expect(itemsOf("m @ abc1234 #2")).toHaveLength(107);
  const scores = server.scores();
  const runScores = scores.filter(({ datasetRunId }) => datasetRunId !== undefined);
  expect(runScores.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["catch_rate", "false_rejection_rate", "section_coverage"]),
  );
  expect(scores.filter(({ name }) => name === "verdict_correct")).toHaveLength(2 * 107);
});

test("the hash of the prompts does not change between two calls", () => {
  expect(promptHash()).toBe(promptHash());
  expect(promptHash()).toMatch(/^[0-9a-f]{12}$/);
});
