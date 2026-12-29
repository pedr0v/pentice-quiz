import { expect, test } from "vitest";
import { queryAll } from "../../src/db/database.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import {
  asksFor,
  fakeClient,
  honestVerdict,
  isVerifierRequest,
  lastMessage,
} from "../support/fake-llm.ts";
import { startSource } from "../support/source-server.ts";
import { testApp } from "../support/test-app.ts";

const SECTIONS = ["Pool", "Gym", "Costs"];
const RULES_TEXT = `# Oak House\n${SECTIONS.map(
  (name, index) =>
    `\n## ${name}\n\n${Array.from({ length: 9 }, (_, n) => `- The ${name} rule number ${n} is code ${index + 1}${n}0.`).join("\n")}\n`,
).join("")}`;

/** Question `n` of a section. Two prompts for one `n` test the same fact. */
const question = (
  section: string,
  n: number,
  prompt = `What is the code of ${section} rule ${n}?`,
) => {
  const code = `${SECTIONS.indexOf(section) + 1}${n}0`;
  return {
    section,
    prompt,
    options: [code, "Nobody knows", "There is no code", "Ask the owner"],
    correct: [0],
    quotes: [`The ${section} rule number ${n} is code ${code}.`],
  } satisfies Candidate;
};

type Request = Parameters<Parameters<typeof fakeClient>[0]>[0];

/** The generator writes 2 questions per section first, and the next ones on a later request. */
async function setup() {
  const llm = { perSection: 2 };
  const all = SECTIONS.flatMap((section) =>
    Array.from({ length: 9 }, (_, n) => question(section, n)),
  );
  const client = fakeClient((request: Request) => {
    if (isVerifierRequest(request)) return honestVerdict(request, all);
    const questions = SECTIONS.filter((section) => asksFor(request, section)).flatMap((section) =>
      all.filter((item) => item.section === section).slice(0, llm.perSection),
    );
    return JSON.stringify({ questions });
  });
  const app = testApp({ client, env: { QUIZ_LENGTH: "5" } });
  const source = await startSource(RULES_TEXT);
  await app.register(source.url);
  const token = await app.invite("oak-house");
  const retake = () => app.call("POST", "/api/attempts", token, { retake: true });
  const factsOf = (attemptId: string) =>
    queryAll<{ factKey: string }>(
      app.deps.db,
      `SELECT q.fact_key AS factKey FROM attempt_questions aq
       JOIN questions q ON q.id = aq.question_id
       WHERE aq.attempt_id = :attemptId ORDER BY aq.position`,
      { attemptId },
    ).map(({ factKey }) => factKey);
  return { ...app, llm, client, token, retake, factsOf };
}

test("a question answered fully right never returns, and a wrong one can", async () => {
  const app = await setup();
  app.llm.perSection = 4;
  await app.ops("POST", "/api/buildings/oak-house/generations", { strategy: "by_section" });
  await app.runDueJobs(); // The bank has 12 questions.

  const first = await app.completeQuiz(app.token, [0, 1]);
  const facts = app.factsOf(first.id);
  const second = await app.completeQuiz(app.token, [0, 1, 2, 3, 4], true);
  for (const known of facts.slice(2)) expect(app.factsOf(second.id)).not.toContain(known);
  // 9 questions are left for 5 positions, so the two wrong questions can also return.
  const third = await app.retake();
  expect(third.status).toBe(201);
  for (const known of facts.slice(2)) expect(app.factsOf(third.body.id)).not.toContain(known);
});

test("a question with the same fact and another text does not return", async () => {
  const app = await setup();
  const first = await app.completeQuiz(app.token);
  const { db } = app.deps;
  // The rule changes. Then the generator writes the same fact with another prompt.
  const [known] = app.factsOf(first.id);
  db.exec(`UPDATE questions SET retired_at = 'now', retired_reason = 'rule_changed'
    WHERE fact_key = '${known}'`);
  db.exec(`INSERT INTO questions (building_id, section, prompt, options, correct_option_ids, quotes,
      risk, source, strategy, prompt_key, fact_key, created_at)
    SELECT building_id, section, 'A new text?', options, correct_option_ids, quotes, risk, source,
      strategy, 'a new text?', fact_key, 'now' FROM questions WHERE fact_key = '${known}'`);
  db.exec(`INSERT INTO document_questions
    SELECT 1, max(id), section, 0, 'hash' FROM questions`);
  app.llm.perSection = 6;
  await app.retake();
  await app.runDueJobs();
  const { status, body } = await app.retake();
  expect(status).toBe(201);
  expect(app.factsOf(body.id)).not.toContain(known);
});

test("with fewer than 5 new questions, the app refuses the retake and queues a generation", async () => {
  const app = await setup();
  const first = await app.completeQuiz(app.token);
  app.client.requests.length = 0;

  const refused = await app.retake();
  expect(refused).toMatchObject({
    status: 503,
    body: {
      error: { code: "retake_not_ready", message: expect.stringContaining("answered right") },
    },
  });
  expect(refused.headers.get("retry-after")).toBe("300");
  expect(app.jobs("generate_questions")[0]).toMatchObject({
    status: "queued",
    payload: { documentId: 1, strategy: "by_section", questionsPerSection: 4 }, // (6 + 5) / 3
  });
  // The result of the first attempt stays available.
  expect((await app.call("GET", `/api/attempts/${first.id}`, app.token)).body).toEqual(first);
  expect(queryAll(app.deps.db, "SELECT id FROM attempts")).toHaveLength(1);

  app.llm.perSection = 4;
  await app.runDueJobs();
  expect(app.client.requests.filter((request) => !isVerifierRequest(request))).toHaveLength(1);
  expect(lastMessage(app.client.requests[0]!)).toContain("What is the code of Pool rule 0?");
  const { status, body } = await app.retake();
  expect(status).toBe(201);
  expect(app.factsOf(body.id).filter((fact) => app.factsOf(first.id).includes(fact))).toEqual([]);
});

test("a small bank gives another reason than the known answers", async () => {
  const app = await setup();
  await app.completeQuiz(app.token, [0, 1, 2, 3, 4]);
  app.deps.db.exec(`UPDATE questions SET retired_at = 'now', retired_reason = 'Unclear rule'
    WHERE id > 4`);
  const { status, body } = await app.retake();
  expect(status).toBe(503);
  expect(body.error.code).toBe("bank_too_small");
  expect(body.error.message).not.toMatch(/know|right|later/);
});

test("many refused retakes queue one job per day", async () => {
  const app = await setup();
  await app.completeQuiz(app.token);
  // Only a retake asks for more questions than the default target.
  const jobs = () =>
    app
      .jobs("generate_questions")
      .filter(({ payload }) => "questionsPerSection" in payload && payload.questionsPerSection);
  for (let request = 0; request < 3; request++) {
    expect((await app.retake()).status).toBe(503);
    await app.runDueJobs(); // The generator finds no new fact.
  }
  expect(jobs()).toHaveLength(1);
  app.wait(25 * 60);
  await app.retake();
  await app.runDueJobs();
  expect(jobs()).toHaveLength(2);
});
