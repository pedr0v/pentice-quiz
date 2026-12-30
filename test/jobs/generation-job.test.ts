import { describe, expect, test, vi } from "vitest";
import { annexHouseRules, annexMarkdown } from "../../eval/sets.ts";
import { queryAll } from "../../src/db/database.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { closeAbandonedRuns } from "../../src/generation/run.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { enqueue } from "../../src/jobs/queue.ts";
import { runNextJob } from "../../src/jobs/worker.ts";
import { RateLimitedError } from "../../src/llm/client.ts";
import {
  asksFor,
  fakeClient,
  HANG,
  honestVerdict,
  isVerifierRequest,
  llmWith,
} from "../support/fake-llm.ts";
import { startSource } from "../support/source-server.ts";
import { testApp } from "../support/test-app.ts";

const markdown = annexMarkdown("harbor-lofts");
const seeds = [
  ...(readSeedCandidates(markdown) as Candidate[]),
  // The seed bank has one question on this section. A complete section needs two.
  {
    section: "Trash and recycling",
    prompt: "Where must a guest not leave bags?",
    options: ["In the hallway", "In the chute", "In the blue bins", "On level B1"],
    correct: [0],
    quotes: ["Do not leave bags in the hallway"],
  },
];
const sectionNames = annexHouseRules("harbor-lofts").sections.map(({ name }) => name);
// The seed bank needs the same words. One more rule gives a document without a seed bank.
const NO_SEED = `${markdown}\n- Keep calm.\n`;

/** An LLM with a switch. `requested` holds the sections of each generation call. */
function switchableLlm() {
  const llm = { down: (_sections: string[]) => false, requested: [] as string[][] };
  const client = fakeClient((request) => {
    if (isVerifierRequest(request)) return honestVerdict(request, seeds);
    const sections = sectionNames.filter((name) => asksFor(request, name));
    llm.requested.push(sections);
    if (llm.down(sections)) return new Error("The provider is down");
    return JSON.stringify({ questions: seeds.filter(({ section }) => sections.includes(section)) });
  });
  return { llm, client };
}

const runsOf = ({ deps }: ReturnType<typeof testApp>) =>
  queryAll<{
    status: string;
    candidates: number;
    accepted: number;
    rejected: number;
    used_seed: 0 | 1;
    error: string | null;
  }>(
    deps.db,
    "SELECT status, candidates, accepted, rejected, error, used_seed FROM generation_runs ORDER BY id",
  );

const enqueueGeneration = ({ deps }: ReturnType<typeof testApp>, documentId = 1) =>
  enqueue(deps.db, deps.now(), {
    kind: "generate_questions",
    payload: { documentId, strategy: "by_section" },
    dedupeKey: `document:${documentId}:by_section`,
  });

describe("the generation job", () => {
  test("a retry calls the models only for the sections that still lack questions", async () => {
    const { llm, client } = switchableLlm();
    llm.down = (sections) => sections.includes("Parking");
    const app = testApp({ client });
    const source = await startSource(NO_SEED);
    await app.register(source.url);
    expect(runsOf(app)).toMatchObject([
      { status: "failed", error: expect.stringContaining("The provider is down") },
    ]);
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "queued", attempts: 1 }]);

    llm.down = () => false;
    llm.requested = [];
    app.wait(1);
    await app.runDueJobs();
    expect(llm.requested).toEqual([sectionNames.slice(0, 4)]);
    expect(runsOf(app)[1]).toMatchObject({ status: "completed", error: null });
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "succeeded", attempts: 2 }]);
  });

  test("models that never answer do not hold back the seed questions", async () => {
    const seededBefore: number[] = [];
    const client = fakeClient(() => {
      seededBefore.push(queryAll(app.deps.db, "SELECT id FROM questions").length);
      return HANG;
    });
    const app = testApp({ client });
    await app.registerAnnex("harbor-lofts");
    // 3 batches and 2 models. The seed questions load after the first batch, not after the last.
    expect(seededBefore).toEqual([0, 0, 19, 19, 19, 19]);
    expect(runsOf(app)).toMatchObject([{ status: "failed", used_seed: 1, accepted: 0 }]);
    const token = await app.invite("harbor-lofts");
    expect((await app.call("POST", "/api/attempts", token)).status).toBe(201);
  });

  test("a verifier that never answers has the same rule", async () => {
    const bankSizes: number[] = [];
    const client = fakeClient((request) => {
      if (isVerifierRequest(request)) return HANG;
      bankSizes.push(queryAll(app.deps.db, "SELECT id FROM questions").length);
      const questions = seeds.filter(({ section }) => asksFor(request, section)).slice(0, 2);
      return JSON.stringify({ questions });
    });
    const app = testApp({ client });
    await app.registerAnnex("harbor-lofts");
    expect(bankSizes).toEqual([0, 19, 19]);
    // The later candidates are now duplicates of the seed questions, so they cost no call.
    expect(client.requests.filter(isVerifierRequest)).toHaveLength(2 * 2);
  });

  test("one accepted question does not hold back the seed questions after an LLM failure", async () => {
    const bankSizes: number[] = [];
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) {
        bankSizes.push(queryAll(app.deps.db, "SELECT id FROM questions").length);
        const questions = seeds.filter(({ section }) => asksFor(request, section)).slice(0, 2);
        return JSON.stringify({ questions });
      }
      const isFirst = client.requests.filter(isVerifierRequest).length === 1;
      return isFirst ? honestVerdict(request, seeds) : HANG;
    });
    const app = testApp({ client });
    await app.registerAnnex("harbor-lofts");
    // The accepted question is also in the seed bank.
    expect(bankSizes).toEqual([0, 19, 19]);
    expect(runsOf(app)).toMatchObject([{ status: "failed", used_seed: 1, accepted: 1 }]);
  });

  test("a batch without an LLM failure does not load the seed questions", async () => {
    const bankSizes: number[] = [];
    const client = fakeClient((request) => {
      bankSizes.push(queryAll(app.deps.db, "SELECT id FROM questions").length);
      const [question] = seeds.filter(({ section }) => asksFor(request, section));
      return JSON.stringify({ questions: [{ ...question!, quotes: ["No rule says this."] }] });
    });
    const app = testApp({ client });
    await app.registerAnnex("harbor-lofts");
    // The gates reject each question. The next batch can still fill the bank.
    expect(bankSizes).toEqual([0, 0, 0]);
    expect(runsOf(app)).toMatchObject([{ used_seed: 1, accepted: 0, rejected: 3 }]);
  });

  test("an LLM failure does not load the seed questions into a bank with 5 questions", async () => {
    const { llm, client } = switchableLlm();
    llm.down = (sections) => !sections.includes("Parking"); // Only the first batch works.
    const app = testApp({ client });
    await app.registerAnnex("harbor-lofts");
    expect(llm.requested.length).toBeGreaterThan(1);
    expect(runsOf(app)).toMatchObject([{ status: "failed", used_seed: 0 }]);
  });

  test("a question that a person retired does not come back", async () => {
    const { client } = switchableLlm();
    const app = testApp({ client });
    const source = await startSource(NO_SEED);
    await app.register(source.url);
    const questions = () =>
      queryAll<{ id: number; section: string }>(app.deps.db, "SELECT id, section FROM questions");
    const before = questions();
    // This section has only 2 questions, so the next run asks for more.
    const { id } = before.find(({ section }) => section === "Trash and recycling")!;
    await app.ops("POST", `/api/questions/${id}/retire`, { reason: "Unclear rule" });

    enqueueGeneration(app);
    await app.runDueJobs();
    expect(questions()).toEqual(before);
    expect(
      queryAll(app.deps.db, "SELECT DISTINCT gate FROM generation_rejections WHERE run_id = 2"),
    ).toEqual([{ gate: "duplicate" }]);
  });

  test("a second run makes no call and adds no question if each section is complete", async () => {
    const { client } = switchableLlm();
    const app = testApp({ client });
    const source = await startSource(NO_SEED);
    await app.register(source.url);
    const calls = client.requests.length;
    const questions = queryAll(app.deps.db, "SELECT id FROM questions").length;

    enqueueGeneration(app);
    await app.runDueJobs();
    expect(client.requests).toHaveLength(calls);
    expect(queryAll(app.deps.db, "SELECT id FROM questions")).toHaveLength(questions);
    expect(runsOf(app)).toMatchObject([{ status: "completed" }, { status: "completed" }]);
  });

  test("a run that needs exactly the limit of LLM calls is complete", async () => {
    const source = await startSource(NO_SEED);
    const runWith = async (maxLlmCallsPerRun: number) => {
      const { client } = switchableLlm();
      const app = testApp({ client });
      app.deps.config.maxLlmCallsPerRun = maxLlmCallsPerRun;
      await app.register(source.url);
      return { calls: client.requests.length, status: runsOf(app)[0]!.status };
    };
    const { calls } = await runWith(1000);
    expect(await runWith(calls)).toEqual({ calls, status: "completed" });
    expect(await runWith(calls - 1)).toEqual({ calls: calls - 1, status: "failed" });
  });

  test("HTTP 429 from each model stops the run, and the queue tries again later", async () => {
    const { client } = switchableLlm();
    const { complete } = client;
    let isLimited = true;
    // The daily limit ends the run after the first accepted question.
    client.complete = (request) => {
      const isFirst = client.requests.filter(isVerifierRequest).length === 0;
      if (!isLimited || !isVerifierRequest(request) || isFirst) return complete(request);
      client.requests.push(request);
      return Promise.reject(new RateLimitedError("Daily limit", 30_000));
    };
    const app = testApp({ client });
    const source = await startSource(NO_SEED);
    await app.register(source.url);
    // One generation, one verdict, then two calls to each of the two models.
    expect(client.requests).toHaveLength(6);
    expect(runsOf(app)).toMatchObject([{ status: "failed", accepted: 1 }]);
    expect(app.jobs("generate_questions")).toMatchObject([
      { status: "queued", attempts: 1, lastError: expect.stringContaining("Daily limit") },
    ]);

    isLimited = false;
    app.wait(1);
    await app.runDueJobs();
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "succeeded" }]);
  });

  /** The process stops during the second batch of a run, so this call never ends. */
  async function stoppedRun() {
    const { llm, client } = switchableLlm();
    const app = testApp({ client });
    const source = await startSource(NO_SEED);
    await app.ops("POST", "/api/buildings", { url: source.url });
    let stopped = false;
    const { complete } = client;
    client.complete = (request) => {
      const isSecondBatch = asksFor(request, "Amenities");
      if (!isSecondBatch || stopped) return complete(request);
      stopped = true;
      return new Promise(() => {});
    };
    void runNextJob(app.deps);
    await vi.waitFor(() => expect(stopped).toBe(true));
    expect(runsOf(app)).toMatchObject([{ status: "running" }]);
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "running" }]);
    const stored = queryAll<{ id: number }>(app.deps.db, "SELECT id FROM questions");
    expect(stored.length).toBeGreaterThan(0);
    llm.requested = [];
    const closed = {
      status: "failed",
      error: "The process stopped during the run",
      candidates: stored.length,
      accepted: stored.length,
      rejected: 0,
    };
    return { ...app, llm, source, stored, closed };
  }

  test("a run that a stopped process left open is closed, and its questions stay", async () => {
    const { llm, stored, closed, ...app } = await stoppedRun();
    app.wait(1); // The lease ends.
    await app.runDueJobs();
    // The app has no HOUSE_RULES_URLS. The row in the queue is enough.
    expect(runsOf(app)).toMatchObject([closed, { status: "completed" }]);
    expect(llm.requested.flat()).toEqual(sectionNames.slice(4));
    expect(queryAll(app.deps.db, "SELECT id FROM questions")).toEqual(
      expect.arrayContaining(stored),
    );
  });

  test("a run is closed if the process also stops during the last attempt of its job", async () => {
    const { closed, ...app } = await stoppedRun();
    app.deps.db.exec("UPDATE jobs SET attempts = 5 WHERE status = 'running'");
    app.wait(1);
    await app.runDueJobs();
    expect(app.jobs("generate_questions")).toMatchObject([
      { status: "failed", lastError: "The process stopped during the last attempt" },
    ]);
    expect(runsOf(app)).toMatchObject([closed]);
  });

  test("a closed run says that it loaded the seed questions before the stop", async () => {
    let calls = 0;
    // The first batch fails, and the process stops during the second one.
    const client = fakeClient(() => (calls++ < 2 ? new Error("The provider is down") : HANG));
    const app = testApp({ client });
    app.deps.llm = llmWith(client, { timeoutMs: 60_000 });
    const source = await startSource(markdown);
    await app.ops("POST", "/api/buildings", { url: source.url });
    void runNextJob(app.deps);
    await vi.waitFor(() => expect(calls).toBe(3));
    app.deps.db.exec("UPDATE jobs SET status = 'failed'");
    closeAbandonedRuns(app.deps.db, app.deps.now());
    expect(runsOf(app)).toMatchObject([
      { status: "failed", error: "The process stopped during the run", used_seed: 1, accepted: 0 },
    ]);
  });

  test("a stopped run is also closed if the document changed before the restart", async () => {
    const { source, closed, ...app } = await stoppedRun();
    source.markdown = `${NO_SEED}- Keep quiet.\n`;
    await app.ops("POST", "/api/buildings/harbor-lofts/refresh");
    app.wait(1);
    await app.runDueJobs();
    expect(runsOf(app)[0]).toMatchObject(closed);
    expect(runsOf(app).filter(({ status }) => status === "running")).toEqual([]);
  });

  test("the boot closes an open run only if no job continues it", async () => {
    const { closed, ...app } = await stoppedRun();
    closeAbandonedRuns(app.deps.db, app.deps.now());
    expect(runsOf(app)).toMatchObject([{ status: "running" }]);
    app.deps.db.exec("UPDATE jobs SET status = 'failed'");
    closeAbandonedRuns(app.deps.db, app.deps.now());
    expect(runsOf(app)).toMatchObject([closed]);
  });

  test("a document change during a run stops the run for the old version", async () => {
    const { llm, client } = switchableLlm();
    const app = testApp({ client });
    const source = await startSource(NO_SEED);
    await app.ops("POST", "/api/buildings", { url: source.url });
    llm.down = () => {
      app.deps.db.exec(`INSERT INTO documents (building_id, content_hash, markdown, fetched_at)
        VALUES (1, 'new', '# Harbor Lofts', 'now')`);
      app.deps.db.exec("UPDATE buildings SET current_document_id = 2");
      return false;
    };
    await app.runDueJobs();
    app.wait(1);
    await app.runDueJobs();
    expect(queryAll(app.deps.db, "SELECT id FROM questions")).toEqual([]);
    expect(runsOf(app)).toMatchObject([{ error: "The document changed during the run" }]);
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "succeeded" }]);
    expect(llm.requested).toHaveLength(1);
  });
});

describe("models that always answer HTTP 429", () => {
  // The text of a provider can be equal to a text of the app. It must not change a decision.
  const rateLimited = () => new RateLimitedError("Daily limit. No LLM API key is set", 0);

  /** Simulates a day with one refresh per hour. */
  async function runOneDay({ wait, runDueJobs }: ReturnType<typeof testApp>) {
    for (let minute = 0; minute < 24 * 60; minute += 5) {
      wait(5);
      await runDueJobs();
    }
  }

  test("a run stops after the first batch, also if one model of the list does not exist", async () => {
    const client = fakeClient(({ model }) =>
      model === "test:model-a" ? new Error("404 No such model") : rateLimited(),
    );
    const app = testApp({ client });
    await app.registerAnnex("harbor-lofts");
    // The missing model gets one call, and the limited model gets one more try.
    expect(client.requests.map(({ model }) => model)).toEqual([
      "test:model-a",
      "test:model-b",
      "test:model-b",
    ]);
  });

  test("with a ready bank, a failed job waits for the cool-down", async () => {
    const client = fakeClient(rateLimited);
    const app = testApp({ client, env: { GENERATION_COOLDOWN_HOURS: "6" } });
    await app.registerAnnex("harbor-lofts");
    await runOneDay(app);
    // One job needs 43 minutes for its 5 tries. The refresh after 6 more hours queues the next one.
    expect(app.jobs("generate_questions")).toHaveLength(4);
    // Each try sends two calls to each of the two models.
    expect(client.requests).toHaveLength(4 * 5 * 4);
  });

  test("with too few questions, the requests of the guests wait after a failed job", async () => {
    const client = fakeClient(rateLimited);
    const app = testApp({ client, env: { EMPTY_BANK_COOLDOWN_MINUTES: "60" } });
    const source = await startSource(NO_SEED);
    const { body } = await app.register(source.url);
    // The refresh of the document must not hide the requests.
    app.deps.db.exec("DELETE FROM jobs WHERE kind = 'refresh_document'");
    const token = await app.invite(body.slug);
    const waitAndAsk = async (minutes: number) => {
      for (let minute = 0; minute < minutes; minute++) {
        app.wait(1);
        await app.runDueJobs();
        expect((await app.call("POST", "/api/attempts", token)).status).toBe(503);
      }
    };
    // The 5 tries need 43 minutes, and the wait starts after the last one.
    await waitAndAsk(43 + 59);
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "failed", attempts: 5 }]);
    await waitAndAsk(2);
    expect(app.jobs("generate_questions")).toHaveLength(2);
  });

  /** The job of the first registration fails all its tries. */
  async function failedJob(active: number) {
    const app = testApp({ client: fakeClient(rateLimited) });
    const { slug } = await app.registerAnnex("harbor-lofts");
    for (let minute = 0; minute < 45; minute++) {
      app.wait(1);
      await app.runDueJobs();
    }
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "failed" }]);
    const { body } = await app.ops("GET", `/api/buildings/${slug}/questions`);
    for (const { id } of body.questions.slice(active)) {
      await app.ops("POST", `/api/questions/${id}/retire`, { reason: "Unclear rule" });
    }
    return { ...app, slug };
  }

  test("a retirement waits if the bank still has 5 questions, and a refresh does not wait", async () => {
    const app = await failedJob(5);
    app.wait(61); // The recurring refresh runs and follows the wait of 6 hours.
    await app.runDueJobs();
    expect(app.jobs("refresh_document").at(-1)).toMatchObject({ status: "succeeded" });
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "failed" }]);
    await app.ops("POST", `/api/buildings/${app.slug}/refresh`);
    expect(app.jobs("generate_questions")).toMatchObject([
      { status: "queued" },
      { status: "failed" },
    ]);
  });

  test("a refresh does not wait if the carry-over failed", async () => {
    let isDown = false;
    const client = fakeClient((request) => {
      if (isDown) return rateLimited();
      if (isVerifierRequest(request)) return honestVerdict(request, seeds);
      return JSON.stringify({
        questions: seeds.filter(({ section }) => asksFor(request, section)),
      });
    });
    const app = testApp({ client });
    const source = await startSource(markdown);
    const { slug } = (await app.register(source.url)).body;
    isDown = true;
    source.markdown = markdown.replace("## Noise\n", "## Noise\n\nBe kind.\n");
    app.wait(61);
    for (let minute = 0; minute < 50; minute++) {
      app.wait(1);
      await app.runDueJobs();
    }
    const failed = [{ status: "failed" }];
    expect(app.jobs("carry_over_questions")).toMatchObject(failed);
    const generations = app.jobs("generate_questions").length;
    await app.ops("POST", `/api/buildings/${slug}/refresh`);
    expect(app.jobs("carry_over_questions")).toMatchObject([{ status: "queued" }, ...failed]);
    await app.runDueJobs();
    // The generation job after the carry-over also does not wait.
    expect(app.jobs("generate_questions")).toHaveLength(generations + 1);
  });

  test("a retirement after a failed job does not wait if fewer than 5 questions stay", async () => {
    const app = await failedJob(4);
    expect(app.jobs("generate_questions")).toMatchObject([
      { status: "queued" },
      { status: "failed" },
    ]);
  });

  test("a restart with an API key does not wait", async () => {
    const app = testApp();
    const { slug } = await app.registerAnnex("harbor-lofts");
    expect(app.jobs("generate_questions")).toMatchObject([{ status: "failed" }]);
    const { client } = switchableLlm();
    app.deps.llm = llmWith(client);
    await app.ops("POST", `/api/buildings/${slug}/refresh`);
    expect(app.jobs("generate_questions")[0]).toMatchObject({ status: "queued" });
  });

  test("the carry-over also waits for the cool-down", async () => {
    let isDown = false;
    const client = fakeClient((request) => {
      if (isDown) return rateLimited();
      if (isVerifierRequest(request)) return honestVerdict(request, seeds);
      return JSON.stringify({
        questions: seeds.filter(({ section }) => asksFor(request, section)),
      });
    });
    const app = testApp({ client });
    const source = await startSource(markdown);
    await app.register(source.url);
    isDown = true;
    source.markdown = markdown.replace("## Noise\n", "## Noise\n\nBe kind.\n");
    await runOneDay(app);
    expect(app.jobs("carry_over_questions")).toHaveLength(4);
  });
});

test("without an API key, the job fails one time and a refresh does not repeat it", async () => {
  const app = testApp();
  const { slug } = await app.registerAnnex("harbor-lofts");
  expect(app.jobs("generate_questions")).toMatchObject([
    { status: "failed", attempts: 1, lastError: "No LLM API key is set" },
  ]);
  await app.ops("POST", `/api/buildings/${slug}/refresh`);
  await app.runDueJobs();
  expect(app.jobs("generate_questions")).toHaveLength(1);
});

test("an error while the app stores the seed bank closes the run, and a later job repairs it", async () => {
  const app = testApp();
  app.deps.db.exec(`CREATE TEMP TRIGGER broken BEFORE INSERT ON questions
    BEGIN SELECT RAISE(ABORT, 'disk error'); END`);
  const { slug } = await app.registerAnnex("harbor-lofts");
  expect(runsOf(app)).toMatchObject([
    { status: "failed", used_seed: 0, error: expect.stringContaining("disk error") },
  ]);
  expect(app.jobs("generate_questions")).toMatchObject([{ status: "queued" }]);

  app.deps.db.exec("DROP TRIGGER broken");
  app.wait(1);
  await app.runDueJobs();
  expect(runsOf(app)[1]).toMatchObject({ status: "failed", used_seed: 1 });
  const { status } = await app.call("POST", "/api/attempts", await app.invite(slug));
  expect(status).toBe(201);
});

test("operations reads the queue", async () => {
  const app = testApp();
  await app.registerAnnex("harbor-lofts");
  enqueueGeneration(app, 1);
  const all = await app.ops("GET", "/api/jobs");
  expect(all.body.jobs.map(({ status }: { status: string }) => status)).toEqual([
    "queued",
    "queued",
    "failed",
  ]);
  const failed = await app.ops("GET", "/api/jobs?status=failed");
  expect(failed.body.jobs).toMatchObject([
    {
      kind: "generate_questions",
      payload: { documentId: 1, strategy: "by_section" },
      attempts: 1,
      maxAttempts: 5,
    },
  ]);
  // The other building has only the job that is for all buildings, and its own jobs.
  const { slug } = await app.registerAnnex("pine-court");
  const own = await app.ops("GET", `/api/jobs?building=${slug}`);
  expect(own.body.jobs.map(({ payload }: { payload: object }) => payload)).toEqual([
    { buildingId: 2 },
    { documentId: 2, strategy: "by_section" },
  ]);
  expect((await app.ops("GET", "/api/jobs?building=unknown")).status).toBe(404);
  expect((await app.ops("GET", "/api/jobs?status=lost")).status).toBe(400);
  expect((await app.call("GET", "/api/jobs")).status).toBe(401);
});
