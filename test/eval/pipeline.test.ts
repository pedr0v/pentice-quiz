import { describe, expect, test } from "vitest";
import { langfuseRunner } from "../../eval/experiment.ts";
import {
  evaluatePipeline,
  formatPipeline,
  pipelineExperiment,
} from "../../eval/pipeline-experiment.ts";
import { createReview, type Outcome, type ReviewEntry } from "../../eval/review.ts";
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
// One batch has the first 10 seeds. The special cases are in its middle and at its end, so the
// position of a verdict is different from the position of a rejection.
const unavailable = seeds[4]!;
const rejected = seeds[9]!;
const isAbout = (request: LlmRequest, { prompt, options }: Candidate) =>
  [`: ${prompt}\n`, ...options].every((text) => lastMessage(request).includes(text));

const answerHonestly = (request: LlmRequest) =>
  isVerifierRequest(request)
    ? honestVerdict(request, seeds)
    : JSON.stringify({ questions: seeds.filter(({ section }) => asksFor(request, section)) });

/** The generator writes the seed questions. `verify` can replace the honest verdict. */
const pipelineClient = (verify: (request: LlmRequest) => FakeReply | undefined = () => undefined) =>
  fakeClient(
    (request) => (isVerifierRequest(request) && verify(request)) || answerHonestly(request),
  );

const valuesOf = (evaluations: { name: string; value: number; comment?: string }[]) =>
  Object.fromEntries(evaluations.map(({ name, value, comment }) => [name, comment ?? value]));

const withVerdict = (entries: ReviewEntry[], verdict: Outcome) =>
  entries.filter(({ verifier }) => verifier === verdict);

test("the pipeline accepts a question only after all five gates", async () => {
  const client = pipelineClient();
  const { report, entries } = await evaluatePipeline(llmWith(client));

  expect(report).toMatchObject({ candidates: 39, accepted: 39, rejections: [], errors: [] });
  expect(report).toMatchObject({ partial: null, batchCounts: { planned: 6, complete: 6 } });
  expect(valuesOf(report.evaluations)).toMatchObject({
    verifier_disagreement_rate: "0/39",
    verifier_unavailable_rate: "0/39",
    section_coverage: "20/20",
  });
  expect(withVerdict(entries, "accepted")).toHaveLength(39);
  expect(entries).toHaveLength(39);
  // 6 batches and one verifier call per question, each to the first model of its list
  expect(client.requests.map(({ model }) => model).toSorted()).toEqual([
    ...Array(6).fill("model-a"),
    ...Array(39).fill("model-b"),
  ]);
});

test("the review has each candidate that passed gates 1 to 4, with its verdict", async () => {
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
  expect(withVerdict(entries, "accepted")).toHaveLength(37);
  expect(withVerdict(entries, "rejected")).toEqual([
    {
      building: "harbor-lofts",
      section: expect.objectContaining({ name: rejected.section }),
      question: expect.objectContaining({ prompt: rejected.prompt, section: rejected.section }),
      verifier: "rejected",
      reason: "The section supports no option",
    },
  ]);
  expect(withVerdict(entries, "no answer")).toMatchObject([
    { question: { prompt: unavailable.prompt }, reason: expect.stringContaining("503") },
  ]);
  const { question } = withVerdict(entries, "rejected")[0]!;
  const correct = question.options.filter(({ id }) => question.correctOptionIds.includes(id));
  expect(correct.map(({ text }) => text).toSorted()).toEqual(
    rejected.correct.map((index) => rejected.options[index]).toSorted(),
  );

  const table = formatPipeline(report);
  expect(table).toContain("| Accepted by all five gates | 95% (37/39) |");
  expect(table).toContain("| Rejected by gate 5, verifier | 2 |");
  expect(table).toContain("| Verifier: disagreement | 3% (1/38) |");
});

test("the review file of a run shows nothing that only the result file has", async () => {
  const client = pipelineClient((request) => {
    if (isAbout(request, unavailable)) return new Error("503");
    return isAbout(request, rejected) ? '{"supported": []}' : undefined;
  });
  const { entries } = await evaluatePipeline(llmWith(client));
  const { index, text } = createReview("Test", null, "seed", entries);
  const blocks = text.split(/^(?=### )/m).slice(1);
  expect(blocks).toHaveLength(39);
  for (const [position, { id, building, section, question }] of index.entries.entries()) {
    // Without the ID, the section, the question and its options, only empty fields remain.
    const visible = [
      `### ${id}`,
      `building: ${building}`,
      `section: ${section.name}`,
      ...section.text.split("\n").map((line) => `> ${line.replace(/\s+/g, " ").trim()}`),
      `prompt: ${question.prompt}`,
      ...question.options.map((option) => `${option.id}. ${option.text}`),
    ];
    const rest = blocks[position]!.split("\n").filter((line) => !visible.includes(line));
    expect(rest.filter((line) => line !== "")).toEqual(["correct:", "quality:", "note:"]);
  }
  const reasons = index.entries.flatMap(({ reason }) => reason ?? []);
  expect(reasons).toHaveLength(2);
  expect(reasons.filter((reason) => text.includes(reason))).toEqual([]);
});

test("a candidate that the batch did not reach is in the review if it passes gates 1 to 4", async () => {
  const [accepted, second] = seeds.filter(({ section }) => section === "Parking");
  const client = fakeClient((request) => {
    if (isVerifierRequest(request)) {
      return isAbout(request, accepted!)
        ? honestVerdict(request, seeds)
        : new RateLimitedError("Limit per minute", 0);
    }
    if (!asksFor(request, "Parking")) return JSON.stringify({ questions: [] });
    const invented = { ...second!, quotes: ["This sentence is not in the rules."] };
    // The second one gets no verdict. No gate checks the last three.
    const questions = [
      accepted,
      second,
      invented,
      accepted,
      { ...second!, prompt: "When do you not pay for street parking?" },
    ];
    return JSON.stringify({ questions });
  });
  const { report, entries } = await evaluatePipeline(llmWith(client));
  expect(report).toMatchObject({ accepted: 1, skipped: 3 });
  expect(entries.map(({ question, verifier }) => [question.prompt, verifier])).toEqual([
    [accepted!.prompt, "accepted"],
    [second!.prompt, "no answer"],
    ["When do you not pay for street parking?", "no answer"],
  ]);
});

test("a second question about one fact in a later batch is a duplicate", async () => {
  const { task, data } = pipelineExperiment(llmWith(pipelineClient()));
  const first = await task(data[0]!);
  const second = await task(data[0]!);
  expect(first.accepted.length).toBeGreaterThan(0);
  expect(second.accepted).toEqual([]);
  expect(second.rejections.every(({ gate }) => gate === "duplicate")).toBe(true);
});

describe("a partial run", () => {
  test("with a generator error and a stopped batch", async () => {
    const client = fakeClient((request) => {
      // The first and the last batch of the first building
      if (!isVerifierRequest(request) && asksFor(request, "Noise")) return new Error("503");
      if (!isVerifierRequest(request) && asksFor(request, "Emergencies")) return '{"items": []}';
      if (isVerifierRequest(request) && isAbout(request, seeds[12]!)) {
        return new RateLimitedError("Limit per minute", 0);
      }
      return answerHonestly(request);
    });
    const { report } = await evaluatePipeline(llmWith(client));

    // Batch 2 has 7 candidates: 2 accepted, 1 without a verdict and 4 not checked.
    expect(report.batchCounts).toEqual({
      planned: 6,
      complete: 3,
      generatorErrors: 2,
      stopped: 1,
      notRun: 0,
    });
    expect(report).toMatchObject({ candidates: 27, accepted: 22, skipped: 4, isStopped: false });
    expect(valuesOf(report.evaluations)).toMatchObject({ verifier_unavailable_rate: "5/27" });
    const table = formatPipeline(report);
    expect(table).toContain("| Batches complete | 3/6 |");
    expect(table).toContain("| Batches with a generator error | 2 |");
    expect(table).toContain("| Accepted by all five gates | 81% (22/27) |");
    expect(table).toContain("| Not checked, because the batch stopped | 4 |");
    expect(table).toContain("PARTIAL: 3 of 6 batches are complete.");
  });

  test("a limit per minute stops each batch, but not the run", async () => {
    const client = pipelineClient(() => new RateLimitedError("Limit per minute", 0));
    const { report } = await evaluatePipeline(llmWith(client));
    expect(report).toMatchObject({
      isStopped: false,
      batchCounts: { complete: 0, stopped: 6, notRun: 0 },
      accepted: 0,
      skipped: 33,
    });
  });

  test("the daily limit stops the run after 3 batches", async () => {
    let requests = 0;
    const client = fakeClient((request) => {
      if (requests++ >= 11) return new RateLimitedError("Daily limit", 0);
      return answerHonestly(request);
    });
    const { report, entries } = await evaluatePipeline(llmWith(client));
    expect(report).toMatchObject({
      isStopped: true,
      batchCounts: { complete: 1, generatorErrors: 3, stopped: 0, notRun: 2 },
    });
    expect(entries).toHaveLength(10);
  });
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
