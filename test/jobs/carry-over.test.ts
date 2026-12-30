import { expect, test } from "vitest";
import { queryAll } from "../../src/db/database.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import {
  asksFor,
  fakeClient,
  HANG,
  type FakeReply,
  honestVerdict,
  isVerifierRequest,
  lastMessage,
  REJECT_ALL,
} from "../support/fake-llm.ts";
import { type LlmRequest, RateLimitedError } from "../../src/llm/client.ts";
import { runNextJob } from "../../src/jobs/worker.ts";
import { startSource } from "../support/source-server.ts";
import { testApp } from "../support/test-app.ts";

const POOL = "- The pool is open 8:00 AM to 8:00 PM.\n- Children need an adult at the pool.";
const COSTS = "- A lost key costs **$20**.\n- A late check-out costs **$35**.";
const NOISE = "- Quiet hours start at **10:00 PM**.\n- Parties need a permission from the office.";
const rules = ({ pool = POOL, costs = COSTS, noise = NOISE, noiseHeading = "Noise" } = {}) =>
  `# Oak House — Rules\n\n## Pool\n\n${pool}\n\n## Costs\n\n${costs}\n\n## ${noiseHeading}\n\n${noise}\n`;
const CLOSED_ON_MONDAYS = `${POOL}\n- The pool is closed on Mondays.`;

const question = (section: string, prompt: string, correct: string, quote: string): Candidate => ({
  section,
  prompt,
  options: [correct, "Never", "It is free", "Ask the owner"],
  correct: [0],
  quotes: [quote],
});
const HOURS = question(
  "Pool",
  "When is the pool open?",
  "8:00 AM to 8:00 PM on each day",
  "The pool is open 8:00 AM to 8:00 PM.",
);
const HOURS_WITH_EXCEPTION = {
  ...question(
    "Pool",
    HOURS.prompt,
    "8:00 AM to 8:00 PM, but not on Mondays",
    "The pool is open 8:00 AM to 8:00 PM.",
  ),
  quotes: ["The pool is open 8:00 AM to 8:00 PM.", "The pool is closed on Mondays."],
};
const QUESTIONS = [
  HOURS,
  question(
    "Pool",
    "Who needs an adult at the pool?",
    "Children",
    "Children need an adult at the pool.",
  ),
  question("Costs", "How much is a lost key?", "$20", "A lost key costs $20."),
  question("Costs", "How much is a late check-out?", "$35", "A late check-out costs $35."),
  question("Noise", "When do quiet hours start?", "10:00 PM", "Quiet hours start at 10:00 PM."),
  question(
    "Noise",
    "What needs a permission?",
    "Parties",
    "Parties need a permission from the office.",
  ),
];

type BankRow = {
  id: number;
  prompt: string;
  retired_reason: string | null;
  linked: 0 | 1;
};

/** A registered building with 6 questions. The verifier reads the exception like a person. */
async function setup() {
  const all = [...QUESTIONS, HOURS_WITH_EXCEPTION];
  const llm = {
    verifier: null as null | ((request: LlmRequest) => FakeReply),
    generator: null as null | (() => FakeReply),
  };
  const client = fakeClient((request) => {
    const text = lastMessage(request);
    if (!isVerifierRequest(request)) {
      if (llm.generator) return llm.generator();
      const known = text.includes("closed on Mondays") ? [HOURS_WITH_EXCEPTION] : [];
      const requested = [...QUESTIONS, ...known].filter(({ section }) => asksFor(request, section));
      return JSON.stringify({ questions: requested });
    }
    if (llm.verifier) return llm.verifier(request);
    if (text.includes("closed on Mondays") && text.includes("on each day")) {
      return REJECT_ALL;
    }
    return honestVerdict(request, all);
  });
  const app = testApp({ client });
  const source = await startSource(rules());
  await app.register(source.url);

  const bank = () =>
    queryAll<BankRow>(
      app.deps.db,
      `SELECT q.id, q.prompt, q.retired_reason,
         EXISTS (SELECT 1 FROM document_questions dq JOIN buildings b
                 ON b.current_document_id = dq.document_id WHERE dq.question_id = q.id) AS linked
       FROM questions q ORDER BY q.id`,
    );
  const verifications = () => client.requests.filter(isVerifierRequest).length;
  async function change(markdown: string) {
    source.markdown = markdown;
    client.requests.length = 0;
    return app.ops("POST", "/api/buildings/oak-house/refresh");
  }
  return { ...app, llm, client, source, bank, verifications, change };
}

test("unchanged sections keep their questions and statistics, without an LLM call", async () => {
  const app = await setup();
  await app.completeQuiz(await app.invite("oak-house"), [0]);
  const missed = () => app.ops("GET", "/api/buildings/oak-house/missed-questions");
  const [bankBefore, missedBefore] = [app.bank(), (await missed()).body];

  // Another layout, another emphasis and another title are not another rule.
  const { body } = await app.change(
    rules({ costs: "* A lost key costs $20.\n* A late   check-out costs __$35__." }).replace(
      "Oak House — Rules",
      "Oak House — New Rules",
    ),
  );
  expect(body).toMatchObject({ activeQuestions: 6, ready: true }); // Before any job runs.
  await app.runDueJobs();
  expect(app.verifications()).toBe(0);
  expect(app.bank()).toEqual(bankBefore);
  expect((await missed()).body).toEqual(missedBefore);
});

test("a section with a new heading keeps its questions after the verifier checks them", async () => {
  const app = await setup();
  await app.change(rules({ noiseHeading: "Quiet hours" }));
  await app.runDueJobs();
  expect(app.verifications()).toBe(2);
  expect(app.bank().every(({ linked }) => linked === 1)).toBe(true);
  expect(
    queryAll(app.deps.db, "SELECT DISTINCT section FROM document_questions WHERE document_id = 2"),
  ).toContainEqual({ section: "Quiet hours" });
});

test("the limit of LLM calls stops a run, and the next run checks the other questions", async () => {
  const app = await setup();
  app.deps.config.maxLlmCallsPerRun = 4;
  // Each section has a new text, so each question needs one call.
  await app.change(rules().replaceAll("\n\n- ", "\n\nBe kind.\n\n- "));
  await runNextJob(app.deps);
  expect(app.verifications()).toBe(4);
  expect(app.jobs("carry_over_questions")).toMatchObject([
    { status: "queued", lastError: expect.stringContaining("limit of 4 LLM calls") },
  ]);
  app.deps.config.maxLlmCallsPerRun = 100;
  app.wait(1);
  await app.runDueJobs();
  expect(app.jobs("carry_over_questions")).toMatchObject([{ status: "succeeded", attempts: 2 }]);
  expect(app.bank().filter(({ linked }) => linked === 1)).toHaveLength(6);
});

test("each view shows the current heading of a renamed section", async () => {
  const app = await setup();
  const token = await app.invite("oak-house");
  const first = await app.completeQuiz(token, [0, 1, 2, 3, 4, 5]);
  await app.change(rules({ noiseHeading: "Quiet hours" }));
  await app.runDueJobs();

  const building = "/api/buildings/oak-house";
  const views = {
    result: (await app.call("GET", `/api/attempts/${first.id}`, token)).body.questions,
    guests: (await app.ops("GET", `${building}/attempts`)).body.questions,
    missed: (await app.ops("GET", `${building}/missed-questions`)).body.questions,
    missedSections: (await app.ops("GET", `${building}/missed-questions`)).body.sections,
    bank: (await app.ops("GET", `${building}/questions`)).body.questions,
  };
  for (const [view, items] of Object.entries(views)) {
    const names = new Set((items as { section: string }[]).map(({ section }) => section));
    expect([view, ...[...names].toSorted()]).toEqual([view, "Costs", "Pool", "Quiet hours"]);
  }
});

test("a renamed heading does not let the same fact enter again", async () => {
  const app = await setup();
  const token = await app.invite("oak-house");
  const first = await app.completeQuiz(token);
  const reworded = QUESTIONS.filter(({ section }) => section === "Noise").map((known) => ({
    ...known,
    section: "Quiet hours",
    prompt: `In this building: ${known.prompt}`,
  }));
  app.llm.verifier = (request) => honestVerdict(request, [...QUESTIONS, ...reworded]);
  app.llm.generator = () => JSON.stringify({ questions: reworded });
  await app.change(rules({ noiseHeading: "Quiet hours" }));
  await app.runDueJobs();
  expect(app.bank()).toHaveLength(6);

  // The guest answered each fact correctly, so no question is left for a retake.
  expect(first.questions).toHaveLength(6);
  expect(await app.call("POST", "/api/attempts", token, { retake: true })).toMatchObject({
    status: 503,
    body: { error: { code: "retake_not_ready" } },
  });
});

test("text that moves to another section does not take its old question with it", async () => {
  const app = await setup();
  // The pool gets new hours. The rule about noise now has the old text of the pool.
  await app.change(rules({ pool: "- The pool is open 9:00 AM to 6:00 PM.", noise: POOL }));
  await app.runDueJobs();
  const hours = app.bank().find(({ prompt }) => prompt === HOURS.prompt)!;
  expect(hours).toMatchObject({ retired_reason: "rule_changed", linked: 0 });
});

test("the verifier checks only the questions of a changed section", async () => {
  const app = await setup();
  await app.change(rules({ costs: `${COSTS}\n- A new key costs **$5**.` }));
  app.llm.generator = () => new Error("Not a part of this test");
  await app.runDueJobs();
  expect(app.verifications()).toBe(2);
  expect(app.bank()).toHaveLength(6);
  expect(app.bank().every(({ linked, retired_reason }) => linked && !retired_reason)).toBe(true);
});

test("an added exception retires the question, and a new one on the rule enters", async () => {
  const app = await setup();
  const old = app.bank().find(({ prompt }) => prompt === HOURS.prompt)!;
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();

  const [retired, successor] = app.bank().filter(({ prompt }) => prompt === HOURS.prompt);
  expect(retired).toEqual({ ...old, retired_reason: "rule_changed", linked: 0 });
  expect(successor).toMatchObject({ retired_reason: null, linked: 1 });
  // The other question of the section is still correct.
  expect(app.bank()[1]).toMatchObject({ retired_reason: null, linked: 1 });
});

test("an exception below a new subheading sends the questions to the verifier", async () => {
  const app = await setup();
  await app.change(
    rules({ pool: `${POOL}\n\n### Exceptions\n\n- The pool is closed on Mondays.` }),
  );
  await app.runDueJobs();
  const prompts = app.client.requests.filter(isVerifierRequest).map(lastMessage);
  expect(prompts.find((text) => text.includes(HOURS.prompt))).toMatch(
    /# Pool\n[^]*### Exceptions\n[^]*closed on Mondays/,
  );
  expect(app.bank()[0]).toMatchObject({ prompt: HOURS.prompt, retired_reason: "rule_changed" });
});

test("a number of the prompt that left the section retires the question without an LLM call", async () => {
  const app = await setup();
  const deposit = {
    ...question("Costs", "Who pays the $90 deposit for a party?", "The guest", "x"),
    quotes: ["The guest pays the deposit before a party."],
  };
  const withDeposit = (text: string) =>
    rules({ costs: `${COSTS}\n- The guest pays the deposit before a party. ${text}` });
  app.llm.verifier = (request) => honestVerdict(request, [...QUESTIONS, deposit]);
  app.llm.generator = () => JSON.stringify({ questions: [deposit] });
  await app.change(withDeposit("It is $90."));
  await app.runDueJobs();
  expect(app.bank().at(-1)).toMatchObject({ prompt: deposit.prompt, linked: 1 });

  // The quote is still there, and this verifier does not see the wrong price.
  await app.change(withDeposit("It is $70."));
  app.llm.generator = () => new Error("Not a part of this test");
  await app.runDueJobs();
  expect(app.bank().at(-1)).toMatchObject({ retired_reason: "rule_changed", linked: 0 });
});

test("a true distractor retires the question only if its section changed", async () => {
  const app = await setup();
  const height = {
    ...question("Costs", "Which statement on the garage is true?", "x", "x"),
    options: [
      "Vehicles taller than 2.0 m do not fit in the garage",
      "Vehicles taller than 2.5 m fit in the garage",
      "It is free",
      "Ask the owner",
    ],
    quotes: ["Vehicles taller than 2.0 m do not fit in the garage."],
  };
  const costs = `${COSTS}\n- ${height.quotes[0]}`;
  app.llm.verifier = (request) => honestVerdict(request, [...QUESTIONS, height]);
  app.llm.generator = () => JSON.stringify({ questions: [height] });
  await app.change(rules({ costs }));
  await app.runDueJobs();
  // An older version of gate 3 accepted this option.
  app.deps.db.exec(`DROP TRIGGER questions_content_is_immutable;
    UPDATE questions SET options = replace(options, '2.5 m fit', '2.5 m do not fit')`);

  app.llm.verifier = () => REJECT_ALL;
  app.llm.generator = () => new Error("Not a part of this test");
  await app.change(rules({ costs, pool: `${POOL}\n- Bring a towel.` }));
  expect(app.bank().at(-1)).toMatchObject({ prompt: height.prompt, linked: 1 });

  const verified: string[] = [];
  app.llm.verifier = (request) => {
    verified.push(lastMessage(request));
    return REJECT_ALL;
  };
  await app.change(rules({ costs: `${costs}\n- The garage has a camera.` }));
  await app.runDueJobs();
  expect(app.bank().at(-1)).toMatchObject({ retired_reason: "rule_changed", linked: 0 });
  // Gate 3 retired it, so the verifier did not receive it.
  expect(verified.join()).toContain("How much is a lost key?");
  expect(verified.join()).not.toContain(height.prompt);
});

test("a removed quote or a removed section retires its questions without an LLM call", async () => {
  const app = await setup();
  await app.change(
    `# Oak House\n\n## Costs\n\n${COSTS.replace("$20", "$30")}\n\n## Noise\n\n${NOISE}\n`,
  );
  app.llm.generator = () => new Error("Not a part of this test");
  await app.runDueJobs();
  // The late check-out question is the only one that needs the verifier.
  expect(app.verifications()).toBe(1);
  expect(app.bank().map(({ retired_reason }) => retired_reason)).toEqual([
    "rule_changed",
    "rule_changed",
    "rule_changed",
    null,
    null,
    null,
  ]);
});

const LOST_KEY = "How much is a lost key?";
test.each([
  ["a sentence gets an exception", "A lost key costs **$20**, except for residents."],
  ["a list item gets an exception", "- A lost key costs **$20**, except for residents"],
  ["a list item without a period gets a condition", "- A lost key costs **$20** for each key"],
  ["its number changes", "A lost key costs **$25**."],
  ["it gets an introduction", "For guests:\n- A lost key costs **$20**."],
])("a changed rule retires its question without an LLM call: %s", async (_, rule) => {
  const app = await setup();
  const verified: string[] = [];
  // This verifier accepts each question, so it cannot be the reason for the retirement.
  app.llm.verifier = (request) => {
    verified.push(lastMessage(request));
    return honestVerdict(request, QUESTIONS);
  };
  app.llm.generator = () => new Error("Not a part of this test");
  await app.change(rules({ costs: `- A late check-out costs **$35**.\n\n${rule}` }));
  await app.runDueJobs();
  const states = app.bank().map(({ prompt, ...state }) => [prompt, state]);
  expect(Object.fromEntries(states)).toMatchObject({
    [LOST_KEY]: { retired_reason: "rule_changed", linked: 0 },
    "How much is a late check-out?": { retired_reason: null, linked: 1 },
  });
  expect(verified).toHaveLength(1);
  expect(verified.join()).not.toContain(LOST_KEY);
});

test.each([
  ["another sentence", `${COSTS.replace("$35", "$45")}`],
  ["the layout of the rule", "* A lost key costs $20\n\nA late check-out costs __$45__."],
])("an unchanged rule goes to the verifier after a change of %s", async (_, costs) => {
  const app = await setup();
  app.llm.generator = () => new Error("Not a part of this test");
  await app.change(rules({ costs }));
  await app.runDueJobs();
  expect(app.verifications()).toBe(1);
  expect(app.bank().find(({ prompt }) => prompt === LOST_KEY)).toMatchObject({ linked: 1 });
});

const questionsPerSection = ({ deps }: { deps: Awaited<ReturnType<typeof setup>>["deps"] }) =>
  Object.fromEntries(
    queryAll<{ section: string; count: number }>(
      deps.db,
      `SELECT dq.section, count(*) AS count FROM document_questions dq
       JOIN questions q ON q.id = dq.question_id
       JOIN buildings b ON b.current_document_id = dq.document_id
       WHERE q.retired_at IS NULL GROUP BY dq.section`,
    ).map(({ section, count }) => [section, count]),
  );

test("a return to an old version writes again the question that it lost", async () => {
  const app = await setup();
  app.wait(1);
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  // The generation of the old version completed before it lost its question.
  app.wait(1);
  await app.change(rules());
  await app.runDueJobs();
  expect(questionsPerSection(app)).toEqual({ Pool: 2, Costs: 2, Noise: 2 });
});

test("a question that the carry-over retires late gets a successor", async () => {
  const app = await setup();
  const parties = {
    ...question("Noise", "Who gives the permission for a party?", "The office", "x"),
    quotes: ["Parties need a permission from the office."],
  };
  // The verifier gives no answer about the pool. The generator writes only a question that the
  // bank has and one on another section, so its run completes.
  app.llm.verifier = (request) =>
    lastMessage(request).includes("pool")
      ? new Error("The provider is down")
      : honestVerdict(request, [parties]);
  app.llm.generator = () => JSON.stringify({ questions: [HOURS, parties] });
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  expect(questionsPerSection(app)).toEqual({ Costs: 2, Noise: 3 });

  app.llm.verifier = null;
  app.llm.generator = null;
  app.wait(1);
  await app.runDueJobs();
  expect(questionsPerSection(app)).toEqual({ Pool: 2, Costs: 2, Noise: 3 });
});

test("a section that gives no question costs a maximum of one run per day", async () => {
  const app = await setup();
  app.wait(1);
  app.llm.generator = () => JSON.stringify({ questions: [HOURS] });
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  const runs = () => app.jobs("generate_questions").length;
  const before = runs();
  app.wait(1);
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  expect(runs()).toBe(before);
  app.wait(60 * 24);
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  expect(runs()).toBe(before + 1);
});

test("without a verdict, a question stays active and unlinked, and the queue tries again", async () => {
  const app = await setup();
  app.llm.verifier = () => new Error("The provider is down");
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  const states = () => app.bank().map(({ retired_reason, linked }) => [retired_reason, linked]);
  expect(states().slice(0, 2)).toEqual([
    [null, 0],
    [null, 0],
  ]);
  expect(app.jobs("carry_over_questions")).toMatchObject([
    {
      status: "queued",
      attempts: 1,
      lastError: expect.stringContaining("Questions without a verdict: 2."),
    },
  ]);

  app.llm.verifier = null;
  app.wait(1);
  await app.runDueJobs();
  expect(states().slice(0, 2)).toEqual([
    ["rule_changed", 0],
    [null, 1],
  ]);
  expect(app.jobs("carry_over_questions")).toMatchObject([{ status: "succeeded" }]);
});

test("an answer that is not clear is no verdict, so the question stays and the queue tries again", async () => {
  const app = await setup();
  app.llm.verifier = (request) =>
    honestVerdict(request, QUESTIONS).replace('"problem":""', '"problem":"It is short."');
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  expect(app.bank().slice(0, 2)).toMatchObject([
    { retired_reason: null, linked: 0 },
    { retired_reason: null, linked: 0 },
  ]);
  const [job] = app.jobs("carry_over_questions");
  expect(job).toMatchObject({ status: "queued", attempts: 1 });
  expect(job!.lastError).toMatch(/^Questions without a verdict: 2\. .* is not clear/);

  app.llm.verifier = (request) => honestVerdict(request, QUESTIONS);
  app.wait(1);
  await app.runDueJobs();
  expect(app.bank().slice(0, 2)).toMatchObject([{ linked: 1 }, { linked: 1 }]);
});

test("a verifier call of the carry-over has the timeout of the verifier", async () => {
  const app = await setup();
  app.deps.llm!.verifierTimeoutMs = 15;
  app.llm.verifier = () => HANG;
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  const [job] = app.jobs("carry_over_questions");
  expect(job!.lastError).toContain("Timeout after 15 ms");
});

test("HTTP 429 from each model stops the carry-over at the first question", async () => {
  const app = await setup();
  app.llm.generator = () => new Error("Not a part of this test");
  app.llm.verifier = () => new RateLimitedError("Daily limit", 30_000);
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  expect(app.verifications()).toBe(4); // Two calls to each of the two models.
  expect(app.jobs("carry_over_questions")).toMatchObject([
    { status: "queued", lastError: expect.stringContaining("Questions without a verdict: 2.") },
  ]);
});

test("an attempt in progress stays on its version, and a new attempt uses the new one", async () => {
  const app = await setup();
  const token = await app.invite("oak-house");
  const { body: open } = await app.call("POST", "/api/attempts", token);
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  // The questions on the pool wait for the job. The start screen shows the open quiz.
  expect((await app.call("GET", "/api/invite", token)).body.quizLength).toBe(6);
  await app.runDueJobs();

  const { body: reloaded } = await app.call("GET", `/api/attempts/${open.id}`, token);
  expect(reloaded).toEqual(open);
  await app.answerAll(token, open);
  const submitted = await app.call("POST", `/api/attempts/${open.id}/submit`, token);
  expect(submitted.body.result.percentage).toBe(100);

  await app.call("POST", "/api/attempts", await app.invite("oak-house", "GUEST-2"));
  expect(queryAll(app.deps.db, "SELECT document_id FROM attempts ORDER BY rowid")).toEqual([
    { document_id: 1 },
    { document_id: 2 },
  ]);
});

test("a document that changes again during the job gets the verdicts of its own text", async () => {
  const app = await setup();
  app.llm.verifier = () => {
    // The operator removes the exception while the verifier reads the text with the exception.
    app.deps.db.exec("UPDATE buildings SET current_document_id = 1");
    return REJECT_ALL;
  };
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  expect(app.bank().every(({ retired_reason, linked }) => !retired_reason && linked)).toBe(true);
});

test("a refresh with the same content queues no work", async () => {
  const app = await setup();
  const before = queryAll(app.deps.db, "SELECT * FROM jobs");
  app.clock.now = new Date(app.clock.now.getTime() + 1000);
  const { body } = await app.change(rules());
  expect(body).toMatchObject({
    lastCheckedAt: "2026-06-01T12:00:01.000Z",
    rulesChangedAt: "2026-06-01T12:00:00.000Z",
  });
  expect(queryAll(app.deps.db, "SELECT * FROM jobs")).toEqual(before);
  expect(queryAll(app.deps.db, "SELECT id FROM documents")).toHaveLength(1);
});

test("the recurring job finds a change, and continues after a failed download", async () => {
  const app = await setup();
  app.source.status = 500;
  app.wait(60);
  await app.runDueJobs();
  expect(app.jobs("refresh_document")).toMatchObject([{ status: "queued", attempts: 1 }]);

  app.source.status = 200;
  app.source.markdown = rules({ pool: CLOSED_ON_MONDAYS });
  app.wait(1);
  await app.runDueJobs();
  expect(queryAll(app.deps.db, "SELECT id FROM documents")).toHaveLength(2);
  expect(app.jobs("refresh_document")).toMatchObject([
    { status: "queued", attempts: 0, runAt: "2026-06-01T14:01:00.000Z" },
    { status: "succeeded" },
  ]);
});

test("without an API key, a changed question waits and a refresh does not repeat the job", async () => {
  const app = await setup();
  app.deps.llm = null;
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  await app.change(rules({ pool: CLOSED_ON_MONDAYS }));
  await app.runDueJobs();
  expect(app.jobs("carry_over_questions")).toMatchObject([{ status: "failed", attempts: 1 }]);
  expect(app.bank().filter(({ linked }) => linked === 0)).toHaveLength(2);
});
