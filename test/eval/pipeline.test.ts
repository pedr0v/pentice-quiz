import { expect, test } from "vitest";
import { langfuseRunner } from "../../eval/experiment.ts";
import {
  evaluatePipeline,
  formatPipeline,
  pipelineExperiment,
} from "../../eval/pipeline-experiment.ts";
import { ANNEX_BUILDINGS, annexMarkdown } from "../../eval/sets.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { type LlmRequest, RateLimitedError } from "../../src/llm/client.ts";
import {
  asksFor,
  type FakeReply,
  fakeClient,
  honestVerdict,
  isVerifierRequest,
  lastMessage,
  llmWith,
} from "../support/fake-llm.ts";
import { langfuseFor, startLangfuseServer } from "../support/langfuse-server.ts";

const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(annexMarkdown(building)) as Candidate[],
);
const [rejected, unavailable] = seeds as [Candidate, Candidate];
const isAbout = (request: LlmRequest, { prompt, options }: Candidate) =>
  [`: ${prompt}\n`, ...options].every((text) => lastMessage(request).includes(text));

/** The generator writes the seed questions. `verify` can replace the honest verdict. */
const pipelineClient = (verify: (request: LlmRequest) => FakeReply | undefined = () => undefined) =>
  fakeClient((request) => {
    if (isVerifierRequest(request)) return verify(request) ?? honestVerdict(request, seeds);
    return JSON.stringify({ questions: seeds.filter(({ section }) => asksFor(request, section)) });
  });

const valuesOf = (evaluations: { name: string; value: number; comment?: string }[]) =>
  Object.fromEntries(evaluations.map(({ name, value, comment }) => [name, comment ?? value]));

test("the pipeline accepts a question only after all five gates", async () => {
  const client = pipelineClient();
  const { report, entries } = await evaluatePipeline(llmWith(client));

  expect(report).toMatchObject({ candidates: 39, accepted: 39, rejections: [], errors: [] });
  expect(valuesOf(report.evaluations)).toMatchObject({
    verifier_disagreement_rate: "0/39",
    verifier_unavailable_rate: "0/39",
    section_coverage: "20/20",
  });
  expect(entries.accepted).toHaveLength(39);
  expect(entries.rejected).toEqual([]);
  // 6 batches and one verifier call per question, each to the first model of its list
  expect(client.requests.map(({ model }) => model).toSorted()).toEqual([
    ...Array(6).fill("model-a"),
    ...Array(39).fill("model-b"),
  ]);
});

test("the review has the disagreements, but not the questions without a verdict", async () => {
  const client = pipelineClient((request) => {
    if (isAbout(request, unavailable)) return new Error("503");
    return isAbout(request, rejected) ? '{"supported": []}' : undefined;
  });
  const { report, entries } = await evaluatePipeline(llmWith(client));

  expect(valuesOf(report.evaluations)).toMatchObject({
    verifier_disagreement_rate: "1/38",
    verifier_unavailable_rate: "1/39",
  });
  expect(report.accepted).toBe(37);
  expect(report.errors).toEqual([expect.stringContaining("503")]);
  expect(entries.accepted).toHaveLength(37);
  expect(entries.rejected).toEqual([
    {
      building: "harbor-lofts",
      question: expect.objectContaining({ prompt: rejected.prompt, section: rejected.section }),
      reason: "The section supports no option",
    },
  ]);
  const { question } = entries.rejected[0]!;
  const correct = question.options.filter(({ id }) => question.correctOptionIds.includes(id));
  expect(correct.map(({ text }) => text).toSorted()).toEqual(
    rejected.correct.map((index) => rejected.options[index]).toSorted(),
  );

  const table = formatPipeline(report);
  expect(table).toContain("| Accepted by all five gates | 95% (37/39) |");
  expect(table).toContain("| Rejected by gate 5, verifier | 2 |");
  expect(table).toContain("| Verifier: disagreement | 3% (1/38) |");
});

test("a second question about one fact in a later batch is a duplicate", async () => {
  const { task, data } = pipelineExperiment(llmWith(pipelineClient()));
  const first = await task(data[0]!);
  const second = await task(data[0]!);
  expect(first.accepted.length).toBeGreaterThan(0);
  expect(second.accepted).toEqual([]);
  expect(second.rejections.every(({ gate }) => gate === "duplicate")).toBe(true);
});

test("a rate-limited verifier stops the pipeline after 3 batches", async () => {
  const client = pipelineClient(() => new RateLimitedError("Daily limit", 0));
  await expect(evaluatePipeline(llmWith(client))).rejects.toThrow("3 consecutive items");
});

test("Langfuse receives both model lists and the rates", async () => {
  const server = await startLangfuseServer();
  const { client, stop } = langfuseFor(server.url);
  const metadata = { generatorModels: "model-a,model-b", verifierModels: "model-b,model-a" };
  const run = { runName: "model-a,model-b > model-b,model-a @ abc1234", metadata };
  await evaluatePipeline(llmWith(pipelineClient()), langfuseRunner(client, run));
  await stop();

  const items = server.spans().filter(({ name }) => name === "experiment-item-run");
  expect(items).toHaveLength(6);
  const attributes = JSON.stringify(items[0]!.attributes);
  for (const text of [run.runName, metadata.generatorModels, metadata.verifierModels]) {
    expect(attributes).toContain(text);
  }
  const names = new Set(server.scores().map(({ name }) => name));
  expect([...names].toSorted()).toEqual([
    "acceptance_rate",
    "multiple_answer_share",
    "section_coverage",
    "verifier_disagreement_rate",
    "verifier_unavailable_rate",
  ]);
});
