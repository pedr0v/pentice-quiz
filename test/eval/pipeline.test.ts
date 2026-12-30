import { describe, expect, onTestFinished, test, vi } from "vitest";
import { langfuseRunner } from "../../eval/experiment.ts";
import {
  evaluatePipeline,
  formatPipeline,
  pipelineExperiment,
} from "../../eval/pipeline-experiment.ts";
import { createReview, type Outcome, type ReviewEntry } from "../../eval/review.ts";
import { banksOf, measureVerifier } from "../../eval/ablation.ts";
import { formatLabels } from "../../eval/label-report.ts";
import { ANNEX_BUILDINGS, annexMarkdown } from "../../eval/sets.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { type LlmRequest, RateLimitedError } from "../../src/llm/client.ts";
import {
  asksFor,
  type FakeReply,
  fakeClient,
  honestVerdict,
  isAbout,
  isVerifierRequest,
  llmWith,
  REJECT_ALL,
} from "../support/fake-llm.ts";
import { labeledEntry } from "../support/review-entries.ts";
import { langfuseFor, startLangfuseServer } from "../support/langfuse-server.ts";

const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(annexMarkdown(building)) as Candidate[],
);
// One batch has the first 10 seeds. The special cases are in its middle and at its end, so the
// position of a verdict is different from the position of a rejection.
const unavailable = seeds[4]!;
const rejected = seeds[9]!;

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
    invalid_quote_rate: "0/39",
    no_valid_quote_rate: "0/39",
    unclear_decision_rate: "0/39",
    section_coverage: "20/20",
  });
  expect(withVerdict(entries, "accepted")).toHaveLength(39);
  expect(entries).toHaveLength(39);
  // 6 batches and one verifier call per question, each to the first model of its list
  expect(client.requests.map(({ model }) => model).toSorted()).toEqual([
    ...Array(6).fill("test:model-a"),
    ...Array(39).fill("test:model-b"),
  ]);
});

test("the review has each candidate that passed gates 1 to 4, with its verdict", async () => {
  const client = pipelineClient((request) => {
    if (isAbout(request, unavailable)) return new Error("503");
    return isAbout(request, rejected) ? REJECT_ALL : undefined;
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
      reason: expect.stringContaining("is not correct: The section"),
      isInBankWithoutVerifier: true,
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
    return isAbout(request, rejected) ? REJECT_ALL : undefined;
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
  const [accepted, second, third] = seeds.filter(({ section }) => section === "Parking");
  const client = fakeClient((request) => {
    if (isVerifierRequest(request)) {
      return isAbout(request, accepted!)
        ? honestVerdict(request, seeds)
        : new RateLimitedError("Limit per minute", 0);
    }
    if (!asksFor(request, "Parking")) return JSON.stringify({ questions: [] });
    const invented = { ...second!, quotes: ["This sentence is not in the rules."] };
    // The second one gets no verdict. No gate checks the last three.
    const questions = [accepted, second, invented, accepted, third];
    return JSON.stringify({ questions });
  });
  const { report, entries } = await evaluatePipeline(llmWith(client));
  expect(report).toMatchObject({ accepted: 1, skipped: 3 });
  expect(entries.map(({ question, verifier }) => [question.prompt, verifier])).toEqual([
    [accepted!.prompt, "accepted"],
    [second!.prompt, "no answer"],
    [third!.prompt, "no answer"],
  ]);
});

test("the bank without the verifier has one question for each fact, as in production", async () => {
  const first = seeds.find(({ prompt }) => prompt === "On which day is street parking free?")!;
  const copy = { ...first, prompt: "Which day has free street parking?" };
  const third = { ...first, prompt: "When do you not pay for street parking?" };
  const client = fakeClient((request) => {
    if (isVerifierRequest(request)) {
      return isAbout(request, copy) ? honestVerdict(request, [copy]) : REJECT_ALL;
    }
    // The next batch of the building has the same fact one more time.
    if (asksFor(request, "Parking")) return JSON.stringify({ questions: [first, copy] });
    return JSON.stringify({ questions: asksFor(request, "Emergencies") ? [third] : [] });
  });
  const { report, entries } = await evaluatePipeline(llmWith(client));
  expect(report).toMatchObject({ candidates: 3, accepted: 1 });
  // The verifier rejected the first one, so production accepted its copy. An app without a verifier
  // keeps the first one and rejects the two copies.
  expect(
    entries.map((entry) => [entry.question.prompt, entry.verifier, entry.isInBankWithoutVerifier]),
  ).toEqual([
    [first.prompt, "rejected", true],
    [copy.prompt, "accepted", false],
  ]);
  const { without, with: withVerifier } = banksOf(
    entries.map((entry) => labeledEntry({ label: "ok", ...entry })),
  );
  expect(without.map(({ question }) => question.prompt)).toEqual([first.prompt]);
  expect(withVerifier.map(({ question }) => question.prompt)).toEqual([copy.prompt]);
});

test("a duplicate of production can be in the bank without the verifier", async () => {
  const base = seeds.find(({ prompt }) => prompt === "On which day is street parking free?")!;
  const other = seeds.find(({ prompt }) => prompt.startsWith("What happens to a car"))!;
  // The second one repeats the fact of the first one. The third one repeats only the second prompt.
  const second = { ...base, prompt: "What do you know about parking on Sunday?" };
  const third = { ...other, prompt: second.prompt };
  const client = fakeClient((request) => {
    if (!isVerifierRequest(request)) {
      const questions = asksFor(request, "Parking") ? [base, second, third] : [];
      return JSON.stringify({ questions });
    }
    return isAbout(request, second) ? honestVerdict(request, [second]) : REJECT_ALL;
  });
  const { entries } = await evaluatePipeline(llmWith(client));
  expect(entries.map(({ verifier, isInBankWithoutVerifier: isIn }) => [verifier, isIn])).toEqual([
    ["rejected", true],
    ["accepted", false],
    // The verifier never received it, so it is no outage.
    [null, true],
  ]);
  expect(entries[2]!.reason).toContain("prompt");
  const labels = entries.map((entry) => labeledEntry({ label: "ok", ...entry }));
  expect(measureVerifier(labels)).toMatchObject({
    noAnswer: { ok: 0, wrong: 0, poor: 0 },
    duplicates: 1,
  });
  const text = formatLabels(createReview("Test", null, "seed", entries).index, labels, 0);
  expect(text).toContain("| Candidates without a verdict, rejected in production | 0 (0 ok");
  expect(text).toContain("duplicates in production | 1 |");
  expect(text).toContain("| ok | 1 | 1 | 0 |");
});

test("the options of a question without an acceptance are also in a random order", async () => {
  const positions = (entries: ReviewEntry[]) =>
    new Set(entries.map(({ question }) => question.correctOptionIds.join()));
  // Each seed has its correct options at the start.
  const strict = await evaluatePipeline(llmWith(pipelineClient(() => REJECT_ALL)));
  expect(withVerdict(strict.entries, "rejected")).toHaveLength(39);
  expect(positions(strict.entries).size).toBeGreaterThan(2);
  const limited = pipelineClient(() => new RateLimitedError("Limit per minute", 0));
  const { report, entries } = await evaluatePipeline(llmWith(limited));
  expect(report.skipped).toBe(33);
  const skipped = entries.filter(({ reason }) => reason!.startsWith("The batch stopped"));
  expect(skipped).toHaveLength(33);
  expect(positions(skipped).size).toBeGreaterThan(2);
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
    expect(report).toMatchObject({ candidates: 27, accepted: 22, skipped: 4, stopReason: null });
    expect(valuesOf(report.evaluations)).toMatchObject({ verifier_unavailable_rate: "5/27" });
    const table = formatPipeline(report);
    expect(table).toContain("| Batches complete | 3/6 |");
    expect(table).toContain("| Batches with a generator error | 2 |");
    // The other batch with a generator error has an output, but no valid one.
    expect(table).toContain("| Generator: batches without an output | 17% (1/6) |");
    expect(table).toMatch(/\| Generator: mean latency of a call with an output \| \d+ ms \|/);
    expect(table).toMatch(/\| Generator: maximum latency of a call with an output \| \d+ ms \|/);
    expect(table).toContain("| Accepted by all five gates | 81% (22/27) |");
    expect(table).toContain("| Not checked, because the batch stopped | 4 |");
    expect(table).toContain("PARTIAL: 3 of 6 batches are complete.");
  });

  test("the generator latency does not count the calls of the verifier", async () => {
    let time = 0;
    vi.spyOn(performance, "now").mockImplementation(() => time);
    onTestFinished(() => void vi.restoreAllMocks());
    const client = fakeClient((request) => {
      time += isVerifierRequest(request) ? 9000 : 100;
      return answerHonestly(request);
    });
    const table = formatPipeline((await evaluatePipeline(llmWith(client))).report);
    expect(table).toContain("| Generator: mean latency of a call with an output | 100 ms |");
    expect(table).toContain("| Generator: maximum latency of a call with an output | 100 ms |");
    expect(table).toContain("| Generator: calls that reached the timeout | 0% (0/6) |");
  });

  test("a limit per minute stops each batch, but not the run", async () => {
    const client = pipelineClient(() => new RateLimitedError("Limit per minute", 0));
    const { report } = await evaluatePipeline(llmWith(client));
    expect(report).toMatchObject({
      stopReason: null,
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
      stopReason: expect.stringContaining("- test:model-a: Daily limit"),
      batchCounts: { complete: 1, generatorErrors: 3, stopped: 0, notRun: 2 },
    });
    expect(entries).toHaveLength(10);
  });
});

test("Langfuse receives both model lists and the rates", async () => {
  const server = await startLangfuseServer();
  const { client, stop } = langfuseFor(server.url);
  const metadata = {
    generatorModels: "test:model-a,test:model-b",
    verifierModels: "test:model-b,test:model-a",
  };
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
    "batches_without_output",
    "generator_max_latency_ms",
    "generator_mean_latency_ms",
    "generator_timeout_rate",
    "invalid_quote_rate",
    "multiple_answer_share",
    "no_valid_quote_rate",
    "section_coverage",
    "unclear_decision_rate",
    "verifier_disagreement_rate",
    "verifier_unavailable_rate",
  ]);
});
