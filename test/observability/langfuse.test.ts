import { hostname, userInfo } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { annexMarkdown } from "../../eval/sets.ts";
import { loadConfig } from "../../src/config.ts";
import { queryAll, queryOne } from "../../src/db/database.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { startLangfuse } from "../../src/observability/langfuse.ts";
import {
  fakeClient,
  honestClient,
  honestVerdict,
  isVerifierRequest,
  REJECT_ALL,
} from "../support/fake-llm.ts";
import { langfuseFor, startLangfuseServer } from "../support/langfuse-server.ts";
import { testApp } from "../support/test-app.ts";

const seeds = readSeedCandidates(annexMarkdown("harbor-lofts")) as Candidate[];

afterEach(() => {
  vi.restoreAllMocks();
});

test("a run makes one trace with its batches, its LLM calls and its scores", async () => {
  const server = await startLangfuseServer();
  const langfuse = langfuseFor(server.url);
  const [rejectedByVerifier] = seeds;
  let isFirst = true;
  const client = fakeClient((request) => {
    if (isVerifierRequest(request)) {
      const answer = honestVerdict(request, seeds);
      return request.messages[1]!.content.includes(rejectedByVerifier!.prompt)
        ? REJECT_ALL
        : answer;
    }
    if (isFirst) {
      isFirst = false;
      return "no JSON";
    }
    const ungrounded = { ...seeds[1], quotes: ["This text is not in the house rules."] };
    return JSON.stringify({ questions: [...seeds.slice(0, 7), ungrounded] });
  });
  const app = testApp({ client, langfuse: langfuse.client });
  await app.registerAnnex("harbor-lofts");
  await langfuse.stop();

  const spans = server.spans();
  expect(new Set(spans.map(({ traceId }) => traceId)).size).toBe(1);
  const root = spans.find(({ name }) => name === "generate_questions")!;
  const { hash } = queryOne<{ hash: string }>(
    app.deps.db,
    "SELECT content_hash AS hash FROM documents",
  )!;
  expect(root.attributes).toMatchObject({
    "langfuse.observation.metadata.building": "harbor-lofts",
    "langfuse.observation.metadata.documentHash": hash,
    "langfuse.observation.metadata.strategy": "by_section",
  });

  // One generation per LLM call, inside the span of its batch.
  const generations = spans.filter(
    ({ attributes }) => attributes["langfuse.observation.type"] === "generation",
  );
  expect(generations).toHaveLength(client.requests.length);
  const batches = spans.filter(({ name }) => name === "batch");
  expect(batches.every(({ parentSpanId }) => parentSpanId === root.spanId)).toBe(true);
  const batchIds = batches.map(({ spanId }) => spanId);
  expect(generations.every(({ parentSpanId }) => batchIds.includes(parentSpanId!))).toBe(true);
  expect(new Set(generations.map(({ name }) => name))).toEqual(
    new Set(["generator", "repair", "verifier"]),
  );
  const invalid = generations.find(({ name }) => name === "generator")!;
  expect(invalid.attributes).toMatchObject({
    "langfuse.observation.model.name": "model-a",
    "langfuse.observation.metadata.provider": "test",
    "langfuse.observation.output": "no JSON",
    "langfuse.observation.level": "WARNING",
    "langfuse.observation.usage_details": '{"input":100,"output":20}',
  });

  const scores = server.scores();
  const { accepted, rejected } = queryOne<{ accepted: number; rejected: number }>(
    app.deps.db,
    "SELECT accepted, rejected FROM generation_runs",
  )!;
  const runScore = (name: string) => scores.find((score) => score.name === name);
  expect(runScore("acceptance_rate")).toMatchObject({
    id: `${root.traceId}-acceptance_rate`,
    traceId: root.traceId,
    value: accepted / (accepted + rejected),
  });
  expect(runScore("verifier_disagreement_rate")!.value).toBeGreaterThan(0);
  expect(runScore("used_seed")).toMatchObject({ value: 0, dataType: "BOOLEAN" });

  // Each candidate has one gate score, with the same counts as the database.
  const gates = scores.filter(({ name }) => name === "gate");
  expect(new Set(gates.map(({ id }) => id)).size).toBe(accepted + rejected);
  expect(gates.every(({ observationId }) => batchIds.includes(observationId!))).toBe(true);
  const stored = queryAll<{ gate: string }>(app.deps.db, "SELECT gate FROM generation_rejections");
  expect(
    gates
      .map(({ value }) => value)
      .filter((value) => value !== "accepted")
      .toSorted(),
  ).toEqual(stored.map(({ gate }) => gate).toSorted());
  expect(new Set(stored.map(({ gate }) => gate))).toContain("grounding");
});

test("a failed call is an error with its position in the fallback list", async () => {
  const server = await startLangfuseServer();
  const langfuse = langfuseFor(server.url);
  const honest = honestClient(seeds);
  const client = fakeClient(() => "");
  client.complete = async (request) => {
    if (request.model === "test:model-a") throw new Error("503 no provider");
    return honest.complete(request);
  };
  await testApp({ client, langfuse: langfuse.client }).registerAnnex("harbor-lofts");
  await langfuse.stop();

  const generators = server.spans().filter(({ name }) => name === "generator");
  expect(generators[0]!.attributes).toMatchObject({
    "langfuse.observation.level": "ERROR",
    "langfuse.observation.status_message": "503 no provider",
  });
  const position = "langfuse.observation.metadata.fallbackPosition";
  expect(generators.slice(0, 2).map(({ attributes }) => attributes[position])).toEqual([0, 1]);
});

test("the carry-over makes a trace with its verifier calls", async () => {
  const server = await startLangfuseServer();
  const langfuse = langfuseFor(server.url);
  const app = testApp({ client: honestClient(seeds), langfuse: langfuse.client });
  const { source, slug } = await app.registerAnnex("harbor-lofts");
  source.markdown = source.markdown.replace("## Noise\n", "## Noise\n\n- Be kind.");
  await app.ops("POST", `/api/buildings/${slug}/refresh`);
  await app.runDueJobs();
  await langfuse.stop();

  const spans = server.spans();
  const root = spans.find(({ name }) => name === "carry_over_questions")!;
  expect(root.attributes["langfuse.observation.metadata.building"]).toBe("harbor-lofts");
  const inTrace = spans.filter(({ traceId }) => traceId === root.traceId);
  expect(inTrace.some(({ name }) => name === "verifier")).toBe(true);
});

test("no payload holds data of a guest or of the host", async () => {
  const server = await startLangfuseServer();
  const langfuse = langfuseFor(server.url);
  const app = testApp({ client: honestClient(seeds), langfuse: langfuse.client });
  const { slug } = await app.registerAnnex("harbor-lofts");
  const guestRef = "BOOKING-REF-7731";
  const token = await app.invite(slug, guestRef);
  const first = await app.completeQuiz(token, [0, 1, 2]);
  await app.completeQuiz(token, [0, 1, 2], true);
  await app.ops("POST", `/api/buildings/${slug}/generations`, { strategy: "by_past_mistakes" });
  await app.runDueJobs();
  await langfuse.stop();

  const strategies = server
    .spans()
    .map(({ attributes }) => attributes["langfuse.observation.metadata.strategy"]);
  expect(strategies).toContain("by_past_mistakes");
  const sent = server.requests.map(({ body }) => body).join("\n");
  const inviteId = queryOne<{ id: number | string }>(app.deps.db, "SELECT id FROM invites")!.id;
  for (const secret of [guestRef, token, first.id, "sk-test", hostname(), userInfo().username]) {
    expect(sent).not.toContain(secret);
  }
  // A short numeric ID can be a part of another number, so this check needs its key.
  expect(sent).not.toMatch(new RegExp(`(invite|guest|attempt)\\w*"?:\\s*"?${inviteId}`, "i"));
  expect(sent).not.toMatch(/guestRef|inviteId|attemptId|process\.owner|command_args/);
});

test.each([
  ["answers with an error", 500],
  ["refuses the keys", 401],
])(
  "Langfuse %s, and the run still completes",
  async (_, status) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await startLangfuseServer(status);
    const langfuse = langfuseFor(server.url, 200);
    const app = testApp({ client: honestClient(seeds), langfuse: langfuse.client });
    await app.registerAnnex("harbor-lofts");
    await expect(langfuse.stop()).resolves.toBeUndefined();
    expect(server.requests.length).toBeGreaterThan(0);
    expect(queryAll(app.deps.db, "SELECT status FROM generation_runs")).toEqual([
      { status: "completed" },
    ]);
    expect(app.jobs("generate_questions")[0]).toMatchObject({ status: "succeeded" });
  },
  15_000,
);

test("Langfuse is not reachable, and the run still completes", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const langfuse = langfuseFor("http://127.0.0.1:1", 200);
  const app = testApp({ client: honestClient(seeds), langfuse: langfuse.client });
  await app.registerAnnex("harbor-lofts");
  await expect(langfuse.stop()).resolves.toBeUndefined();
  expect(app.jobs("generate_questions")[0]).toMatchObject({ status: "succeeded" });
});

test("without both keys, the app sends nothing", async () => {
  const server = await startLangfuseServer();
  for (const env of [{}, { LANGFUSE_PUBLIC_KEY: "pk-test" }, { LANGFUSE_SECRET_KEY: "sk-test" }]) {
    const { langfuse } = loadConfig({ ...env, LANGFUSE_BASE_URL: server.url });
    expect(startLangfuse(langfuse)).toBeNull();
  }
  await testApp({ client: honestClient(seeds) }).registerAnnex("harbor-lofts");
  expect(server.requests).toEqual([]);
});
