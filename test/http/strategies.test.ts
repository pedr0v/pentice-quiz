import { expect, test } from "vitest";
import { annexMarkdown } from "../../eval/sets.ts";
import { type Database, queryAll, queryOne } from "../../src/db/database.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import type { StrategyName } from "../../src/generation/strategies.ts";
import { enqueue } from "../../src/jobs/queue.ts";
import {
  asksFor,
  fakeClient,
  honestVerdict,
  isVerifierRequest,
  lastMessage,
} from "../support/fake-llm.ts";
import { testApp } from "../support/test-app.ts";

const seeds = readSeedCandidates(annexMarkdown("harbor-lofts")) as Candidate[];
const ANOTHER_ANGLE: Candidate = {
  section: "Noise",
  prompt: "What can a guest lose because of noise?",
  options: ["The stay and the refund", "The door code", "The parking spot", "Nothing"],
  correct: [0],
  quotes: ["Two noise complaints in one stay end the stay without a refund."],
};

async function setup(env: Record<string, string> = {}) {
  const client = fakeClient((request) => {
    if (isVerifierRequest(request)) return honestVerdict(request, [...seeds, ANOTHER_ANGLE]);
    const isSecondRound = lastMessage(request).includes("another angle");
    const questions = isSecondRound
      ? [ANOTHER_ANGLE]
      : seeds.filter(({ section }) => asksFor(request, section));
    return JSON.stringify({ questions });
  });
  const app = testApp({ client, env });
  const { slug } = await app.registerAnnex("harbor-lofts");
  client.requests.length = 0;
  const generate = async (strategy: string) => {
    const response = await app.ops("POST", `/api/buildings/${slug}/generations`, { strategy });
    await app.runDueJobs();
    return response;
  };
  return { ...app, client, slug, generate };
}

test("by_past_mistakes makes no call and no run without statistics", async () => {
  const { generate, client, deps, jobs } = await setup();
  expect((await generate("by_past_mistakes")).status).toBe(202);
  expect(client.requests).toEqual([]);
  expect(queryAll(deps.db, "SELECT id FROM generation_runs")).toHaveLength(1);
  expect(jobs("generate_questions")[0]).toMatchObject({ status: "succeeded" });
});

test("by_past_mistakes sends the missed rules, and the bank stores the strategy", async () => {
  const { generate, client, deps, slug, invite, call } = await setup();
  const token = await invite(slug);
  const { body: attempt } = await call("POST", "/api/attempts", token, { strategy: "by_risk" });
  for (const { position, options } of attempt.questions) {
    // The first option can be right by chance, so this guest makes some mistakes.
    const optionIds = [options[0].id];
    await call("PUT", `/api/attempts/${attempt.id}/answers/${position}`, token, { optionIds });
  }
  await call("POST", `/api/attempts/${attempt.id}/submit`, token);

  await generate("by_past_mistakes");
  const generation = client.requests.filter((request) => !isVerifierRequest(request));
  expect(generation.length).toBeGreaterThan(0);
  const missedQuotes = queryAll<{ quotes: string }>(
    deps.db,
    `SELECT q.quotes FROM answer_facts f JOIN questions q ON q.id = f.question_id
     WHERE f.outcome <> 'correct'`,
  ).flatMap(({ quotes }) => JSON.parse(quotes) as string[]);
  const sent = generation.map(lastMessage).join("\n");
  for (const quote of missedQuotes) expect(sent).toContain(quote);
  expect(sent).not.toContain("Check-in opens at");
  expect(
    queryOne(deps.db, "SELECT strategy FROM questions WHERE prompt = :prompt", {
      prompt: ANOTHER_ANGLE.prompt,
    }),
  ).toEqual({ strategy: "by_past_mistakes" });
});

test("by_risk sends other content than by_section and stores its strategy", async () => {
  const { generate, client, deps } = await setup();
  await generate("by_risk");
  const sent = client.requests.filter((request) => !isVerifierRequest(request)).map(lastMessage);
  expect(sent).toHaveLength(2); // 8 sentences in batches of 4
  expect(sent.join("\n")).not.toContain("Check-in opens at");
  expect(
    queryAll(deps.db, "SELECT strategy, count(*) AS count FROM questions GROUP BY strategy"),
  ).toEqual([
    { strategy: "by_risk", count: 1 },
    { strategy: "by_section", count: 19 },
  ]);
  expect(queryAll(deps.db, "SELECT strategy FROM generation_runs ORDER BY id")).toEqual([
    { strategy: "by_section" },
    { strategy: "by_risk" },
  ]);
});

test("an attempt uses and stores the strategy of the request", async () => {
  const { call, invite, slug, deps } = await setup();
  const token = await invite(slug);
  const { body, status } = await call("POST", "/api/attempts", token, { strategy: "by_risk" });
  expect(status).toBe(201);
  const risks = queryAll<{ risk: number }>(
    deps.db,
    `SELECT q.risk FROM attempt_questions aq JOIN questions q ON q.id = aq.question_id
     WHERE aq.attempt_id = :id ORDER BY aq.position`,
    { id: body.id },
  ).map(({ risk }) => risk);
  expect(risks).toEqual(risks.toSorted((a, b) => a - b));
  const highest = queryOne<{ risk: number }>(deps.db, "SELECT max(risk) AS risk FROM questions")!;
  expect(risks.at(-1)).toBe(highest.risk);
  expect(queryOne(deps.db, "SELECT strategy FROM attempts")).toEqual({ strategy: "by_risk" });
  expect(JSON.stringify(body)).not.toMatch(/risk|strategy/);

  expect((await call("POST", "/api/attempts", token, { strategy: "by_luck" })).status).toBe(400);
});

test("QUIZ_STRATEGY applies to a request that names no strategy", async () => {
  const { call, invite, slug, deps } = await setup({ QUIZ_STRATEGY: "by_risk" });
  const strategies = () => queryAll(deps.db, "SELECT strategy FROM attempts ORDER BY guest_ref");
  await call("POST", "/api/attempts", await invite(slug, "GUEST-1"), { retake: false });
  expect(strategies()).toEqual([{ strategy: "by_risk" }]);
  const other = { strategy: "by_section" };
  await call("POST", "/api/attempts", await invite(slug, "GUEST-2"), other);
  expect(strategies()).toEqual([{ strategy: "by_risk" }, other]);
});

test("the generation route validates its input and does not queue a job two times", async () => {
  const { ops, slug, call } = await setup();
  const path = `/api/buildings/${slug}/generations`;
  expect((await ops("POST", path, { strategy: "by_risk" })).body.queued).toBe(true);
  expect((await ops("POST", path, { strategy: "by_risk" })).body.queued).toBe(false);
  expect((await ops("POST", path, { strategy: "by_past_mistakes" })).body.queued).toBe(true);
  expect((await ops("POST", path, {})).status).toBe(400);
  expect((await ops("POST", "/api/buildings/no/generations", { strategy: "by_risk" })).status).toBe(
    404,
  );
  expect((await call("POST", path, null, { strategy: "by_risk" })).status).toBe(401);
});

test.each(["by_luck", "toString", "", null])(
  "the strategy %j cannot reach the database",
  async (strategy) => {
    const { call, ops, invite, slug, deps, runDueJobs, jobs } = await setup();
    const token = await invite(slug);
    const rowsBefore = countStrategyRows(deps.db);
    const path = `/api/buildings/${slug}/generations`;
    expect((await ops("POST", path, { strategy })).status).toBe(400);
    expect((await call("POST", "/api/attempts", token, { strategy })).status).toBe(400);

    // A job of another app version has no route before it.
    const payload = { documentId: 1, strategy: strategy as StrategyName };
    enqueue(deps.db, deps.now(), { kind: "generate_questions", payload, dedupeKey: "other" });
    await runDueJobs();
    expect(jobs("generate_questions")[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: `Unknown strategy: ${strategy}`,
    });
    expect(countStrategyRows(deps.db)).toEqual(rowsBefore);
  },
);

const countStrategyRows = (db: Database) =>
  queryOne(
    db,
    `SELECT (SELECT count(*) FROM generation_runs) AS runs, (SELECT count(*) FROM questions) AS questions,
       (SELECT count(*) FROM attempts) AS attempts`,
  );
