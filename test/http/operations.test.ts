import { describe, expect, test } from "vitest";
import { queryAll } from "../../src/db/database.ts";
import { fakeClient, isVerifierRequest, REJECT_ALL } from "../support/fake-llm.ts";
import { testApp } from "../support/test-app.ts";

type MissedQuestion = {
  questionId: number;
  asked: number;
  wrong: number;
  partial: number;
  missRate: number;
  needsReview: boolean;
  fewAnswers: boolean;
};

/** A quiz length of 5 with a bank of 5 questions gives each guest the same quiz. */
async function setup(bankSize = 5) {
  const app = testApp({ env: { QUIZ_LENGTH: "5" } });
  const { slug } = await app.registerAnnex("harbor-lofts");
  const { body } = await app.ops("GET", `/api/buildings/${slug}/questions`);
  for (const { id } of body.questions.slice(bankSize)) {
    await app.ops("POST", `/api/questions/${id}/retire`, { reason: "test setup" });
  }
  const missed = async (query = ""): Promise<{ questions: MissedQuestion[]; sections: object[] }> =>
    (await app.ops("GET", `/api/buildings/${slug}/missed-questions${query}`)).body;
  return { ...app, slug, missed };
}

describe("missed questions", () => {
  test("the most missed question comes first, and only it needs a review", async () => {
    const { slug, invite, completeQuiz, missed } = await setup();
    // 5 guests. All miss position 4, and one misses position 1 too.
    for (let guest = 1; guest <= 5; guest++) {
      await completeQuiz(await invite(slug, `GUEST-${guest}`), guest === 1 ? [1, 4] : [4]);
    }
    const { questions } = await missed();
    expect(questions.map(({ asked, wrong, missRate }) => [asked, wrong, missRate])).toEqual([
      [5, 5, 1],
      [5, 1, 0.2],
      [5, 0, 0],
      [5, 0, 0],
      [5, 0, 0],
    ]);
    expect(questions.map(({ needsReview }) => needsReview)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  test("a question with few answers comes after the others and has a mark", async () => {
    // The bank has more questions than a quiz, so the numbers of answers are different.
    const { slug, invite, completeQuiz, missed } = await setup(9);
    for (let guest = 1; guest <= 9; guest++) {
      await completeQuiz(await invite(slug, `GUEST-${guest}`), guest % 2 === 0 ? [0, 2] : [1]);
    }
    const { questions } = await missed();
    const isFew = questions.map(({ asked }) => asked < 5);
    expect(new Set(isFew)).toEqual(new Set([true, false]));
    expect(questions.map(({ fewAnswers }) => fewAnswers)).toEqual(isFew);
    expect(isFew).toEqual(isFew.toSorted());
    for (const few of [true, false]) {
      const rates = questions.filter((item) => item.fewAnswers === few).map((q) => q.missRate);
      expect(rates).toEqual(rates.toSorted((a, b) => b - a));
    }
  });

  test("a question needs a review from a miss rate of 80%", async () => {
    const { slug, invite, completeQuiz, missed } = await setup();
    // 4 of 5 guests miss position 4, and 3 of 5 miss position 1.
    for (const [index, wrong] of [[1, 4], [1, 4], [1, 4], [4], []].entries()) {
      await completeQuiz(await invite(slug, `GUEST-${index}`), wrong);
    }
    const { questions } = await missed();
    expect(questions.slice(0, 2)).toMatchObject([
      { missRate: 0.8, needsReview: true },
      { missRate: 0.6, needsReview: false },
    ]);
  });

  test("4 answers are not enough for the review flag", async () => {
    const { slug, invite, completeQuiz, missed } = await setup();
    for (let guest = 1; guest <= 4; guest++) {
      await completeQuiz(await invite(slug, `GUEST-${guest}`), [4]);
    }
    expect((await missed()).questions[0]).toMatchObject({ missRate: 1, needsReview: false });
  });

  test("a retake counts only on request, and an open attempt never counts", async () => {
    const { slug, call, invite, answerAll, completeQuiz, missed } = await setup();
    const token = await invite(slug);
    // A retake has no question that the guest answered right, so this guest makes only mistakes.
    await completeQuiz(token, [0, 1, 2, 3, 4]);
    await completeQuiz(token, [0, 1, 2, 3, 4], true);
    const { body: open } = await call("POST", "/api/attempts", token, { retake: true });
    await answerAll(token, open, [0, 1, 2, 3, 4]);

    expect((await missed()).questions[0]).toMatchObject({ asked: 1, wrong: 1, missRate: 1 });
    expect((await missed("?firstAttemptsOnly=false")).questions[0]).toMatchObject({
      asked: 2,
      wrong: 2,
      missRate: 1,
    });
  });

  test("a partial answer is a miss, and the sections add up their questions", async () => {
    const { deps, slug, call, invite, answerAll, missed } = await setup();
    const token = await invite(slug);
    const { body: attempt } = await call("POST", "/api/attempts", token);
    await answerAll(token, attempt);
    const multiple = attempt.questions.find((q: { multiple: boolean }) => q.multiple).position;
    const [{ ids }] = queryAll<{ ids: string }>(
      deps.db,
      `SELECT q.correct_option_ids AS ids FROM attempt_questions aq
       JOIN questions q ON q.id = aq.question_id WHERE aq.position = ${multiple}`,
    ) as [{ ids: string }];
    await call("PUT", `/api/attempts/${attempt.id}/answers/${multiple}`, token, {
      optionIds: [JSON.parse(ids)[0]],
    });
    await call("POST", `/api/attempts/${attempt.id}/submit`, token);

    const { questions, sections } = await missed();
    expect(questions[0]).toMatchObject({ asked: 1, wrong: 0, partial: 1, missRate: 1 });
    // The first 5 questions of the bank come from 2 sections: 3 and 2 questions.
    expect(sections).toMatchObject([
      { asked: expect.any(Number), partial: 1 },
      { asked: expect.any(Number), partial: 0, missRate: 0 },
    ]);
    const asked = (sections as { asked: number }[]).map((section) => section.asked);
    expect(asked.toSorted()).toEqual([2, 3]);
  });

  test("a wrong query gives 400", async () => {
    const { ops, slug } = await setup();
    const path = `/api/buildings/${slug}/missed-questions?firstAttemptsOnly=maybe`;
    expect((await ops("GET", path)).status).toBe(400);
  });
});

test("a retired question leaves the statistics and new quizzes, but not past attempts", async () => {
  const { ops, call, slug, invite, completeQuiz, missed } = await setup();
  const token = await invite(slug);
  const attempt = await completeQuiz(token, [0]);
  const { questionId } = (await missed()).questions[0]!;

  const path = `/api/questions/${questionId}/retire`;
  const messageFor = async (reason: string) => {
    const { status, body } = await ops("POST", path, { reason });
    expect(status).toBe(400);
    return body.error.message;
  };
  expect((await ops("POST", path, {})).status).toBe(400);
  // The desk shows the message, so it must name the problem.
  expect(await messageFor(" a ")).toBe(
    "The request is not valid. The reason needs 3 to 500 characters.",
  );
  // The app uses this reason to release the keys of a question.
  expect(await messageFor(" rule_changed ")).toBe(
    'The request is not valid. The app uses "rule_changed" itself. Write another reason.',
  );
  expect((await ops("POST", path, { reason: "Unclear rule" })).status).toBe(200);
  expect((await ops("POST", path, { reason: "Again" })).status).toBe(409);
  expect((await ops("POST", "/api/questions/9999/retire", { reason: "None" })).status).toBe(404);

  expect((await missed()).questions.map((question) => question.questionId)).not.toContain(
    questionId,
  );
  expect((await call("GET", `/api/attempts/${attempt.id}`, token)).body).toEqual(attempt);
  // The bank has 4 active questions now.
  const other = await call("POST", "/api/attempts", await invite(slug, "GUEST-2"));
  expect(other.status).toBe(503);
  const { body } = await ops("GET", `/api/buildings/${slug}/questions`);
  expect(body.questions).toContainEqual(
    expect.objectContaining({ id: questionId, retiredReason: "Unclear rule" }),
  );
});

describe("the question bank", () => {
  type Item = { id: number; section: string; retiredAt: string | null; retiredReason: string };
  const isActive = ({ retiredAt }: Item) => retiredAt === null;
  const idsOf = (items: Item[]) => items.map(({ id }) => id);

  /** The rules of the section "Parking" get another text. */
  async function changeParking() {
    const app = testApp();
    const { slug, source } = await app.registerAnnex("harbor-lofts");
    const read = async (building = slug): Promise<Item[]> =>
      (await app.ops("GET", `/api/buildings/${building}/questions`)).body.questions;
    const [staffChoice] = await read();
    await app.ops("POST", `/api/questions/${staffChoice!.id}/retire`, { reason: "Unclear rule" });
    const before = await read();
    source.markdown = source.markdown.replace(/^## Parking\n[^]*?(?=^## )/m, (section) =>
      section.replace(/^- .*$/gm, "$& Not on Mondays."),
    );
    await app.ops("POST", `/api/buildings/${slug}/refresh`);
    return { ...app, read, before, staffChoice: before[0]! };
  }

  test("keeps the retired questions of an older version of the house rules", async () => {
    const { deps, read, before, staffChoice, runDueJobs } = await changeParking();
    expect(idsOf(before)).toEqual(
      queryAll<{ id: number }>(
        deps.db,
        `SELECT question_id AS id FROM document_questions WHERE document_id = 1
         ORDER BY section_order, question_id`,
      ).map(({ id }) => id),
    );
    await runDueJobs();
    const after = await read();
    expect(new Set(idsOf(after)).size).toBe(after.length);

    // The active questions come first, in the order of the document.
    const kept = before.filter((item) => isActive(item) && item.section !== "Parking");
    expect(after.slice(0, kept.length)).toEqual(kept);
    const retired = after.slice(kept.length);
    expect(retired).toContainEqual(staffChoice);
    expect(staffChoice.retiredReason).toBe("Unclear rule");
    const byApp = retired.filter(({ id }) => id !== staffChoice.id);
    expect(byApp).not.toEqual([]);
    for (const item of byApp) {
      expect(item).toMatchObject({ section: "Parking", retiredReason: "rule_changed" });
    }
    const stored = queryAll<{ id: number }>(
      deps.db,
      "SELECT id FROM questions WHERE retired_at IS NOT NULL ORDER BY id",
    );
    expect(idsOf(retired)).toEqual(stored.map(({ id }) => id));
  });

  test("does not have an active question that waits for its check", async () => {
    // No job ran, so the active questions about parking have no link to the new version.
    const { read, before } = await changeParking();
    const parking = before.filter((item) => isActive(item) && item.section === "Parking");
    expect(parking).not.toEqual([]);
    const after = idsOf(await read());
    for (const { id } of parking) expect(after).not.toContain(id);
  });

  test("does not have a retired question of another building", async () => {
    const { registerAnnex, read, runDueJobs } = await changeParking();
    await runDueJobs();
    const { slug } = await registerAnnex("pine-court");
    const other = await read(slug);
    expect(other).not.toEqual([]);
    expect(other.filter((item) => !isActive(item))).toEqual([]);
    const own = idsOf(await read());
    for (const { id } of other) expect(own).not.toContain(id);
  });
});

test("the front desk sees the latest attempt, the history and the missed rules", async () => {
  const { ops, slug, invite, completeQuiz } = await setup(19);
  const token = await invite(slug, "GUEST-1");
  const first = await completeQuiz(token, [0, 1, 2]);
  const second = await completeQuiz(token, [4], true);
  await completeQuiz(await invite(slug, "GUEST-2"));

  const { body } = await ops("GET", `/api/buildings/${slug}/attempts`);
  const guest = body.guests.find(({ guestRef }: { guestRef: string }) => guestRef === "GUEST-1");
  expect(body.guests).toHaveLength(2);
  expect(guest).toMatchObject({
    latest: {
      attemptId: second.id,
      attemptNumber: 2,
      passed: true,
    },
    earlier: [{ attemptId: first.id, passed: false }],
  });
  expect(body.totals).toEqual({ guests: 2, finished: 2, passedFirstTry: 1 });

  // The page holds the text of each missed rule one time.
  expect(guest.missedRules).toContainEqual({ questionId: expect.any(Number), outcome: "wrong" });
  const ids: number[] = guest.missedRules.map(
    ({ questionId }: { questionId: number }) => questionId,
  );
  expect(body.questions.map(({ id }: { id: number }) => id)).toEqual(ids.toSorted((a, b) => a - b));
  expect(body.questions[0]).toEqual({
    id: expect.any(Number),
    section: expect.any(String),
    prompt: expect.any(String),
    quotes: expect.arrayContaining([expect.any(String)]),
  });
});

test("the guest list has pages, and no guest is on two of them", async () => {
  const { ops, call, slug, invite, completeQuiz, wait } = await setup(19);
  const tokens = new Map<string, string>();
  for (const guestRef of ["DONE-1", "DONE-2", "OPEN-1", "NEW-1", "NEW-2"]) {
    tokens.set(guestRef, await invite(slug, guestRef));
  }
  await call("POST", "/api/attempts", tokens.get("OPEN-1"));
  wait(1);
  await completeQuiz(tokens.get("DONE-1")!);
  wait(1);
  await completeQuiz(tokens.get("DONE-2")!, [0]);

  const read = async (query: string) =>
    (await ops("GET", `/api/buildings/${slug}/attempts?${query}`)).body;
  const refs = ({ guests }: { guests: { guestRef: string }[] }) =>
    guests.map(({ guestRef }) => guestRef);
  const first = await read("limit=2");
  expect(refs(first)).toEqual(["DONE-2", "DONE-1"]);
  expect(first.totals).toEqual({ guests: 5, finished: 2, passedFirstTry: 2 });

  // A guest who finishes between two reads moves up, so the next page does not repeat DONE-1.
  wait(1);
  await completeQuiz(tokens.get("NEW-1")!);
  const second = await read(`limit=2&cursor=${first.nextCursor}`);
  expect(refs(second)).toEqual(["OPEN-1", "NEW-2"]);
  expect(second.guests[1]).toMatchObject({ latest: null, earlier: [], invites: [{ id: 5 }] });
  expect(second.nextCursor).toBeNull();
  expect(refs(await read(""))).toEqual(["NEW-1", "DONE-2", "DONE-1", "OPEN-1", "NEW-2"]);

  for (const query of ["limit=0", "limit=101", "cursor=x", "page=2"]) {
    const { status } = await ops("GET", `/api/buildings/${slug}/attempts?${query}`);
    expect([query, status]).toEqual([query, 400]);
  }
});

test("an open retake does not hide the submitted result", async () => {
  const { ops, call, slug, invite, completeQuiz, wait } = await setup(19);
  const token = await invite(slug, "GUEST-1");
  const open = await call("POST", "/api/attempts", token);
  const guest = async () => (await ops("GET", `/api/buildings/${slug}/attempts`)).body.guests[0];
  const booking = async () => (await ops("GET", `/api/buildings/${slug}/invites`)).body.invites[0];
  expect(await guest()).toMatchObject({
    latest: { attemptId: open.body.id, status: "in_progress", answered: 0, questions: 5 },
    retakeInProgress: false,
  });

  const first = await completeQuiz(token);
  await call("POST", "/api/attempts", token, { retake: true });
  expect(await guest()).toMatchObject({
    latest: { attemptId: first.id, status: "submitted", percentage: 100 },
    retakeInProgress: true,
    earlier: [],
  });
  expect(await booking()).toMatchObject({ state: "submitted", retakeInProgress: true });

  wait(73 * 60); // The retake expires. No recurring job runs in this test.
  expect(await guest()).toMatchObject({ latest: { attemptId: first.id }, retakeInProgress: false });
  expect(await booking()).toMatchObject({ state: "submitted", retakeInProgress: false });
});

test("operations sees each generation run with its rejected questions", async () => {
  const invented = {
    section: "Noise",
    prompt: "When does the bar close?",
    options: ["1:00 AM", "2:00 AM", "3:00 AM", "4:00 AM"],
    correct: [0],
    quotes: ["The bar closes at 1:00 AM."],
  };
  const app = testApp({
    client: fakeClient((request) =>
      isVerifierRequest(request) ? REJECT_ALL : JSON.stringify({ questions: [invented] }),
    ),
  });
  const { slug } = await app.registerAnnex("harbor-lofts");
  const { body } = await app.ops("GET", `/api/buildings/${slug}/generations`);
  expect(body.runs).toMatchObject([
    {
      status: "failed",
      usedSeed: true,
      candidates: 3, // one in each of the 3 batches
      rejected: 3,
      error: "The bank has only 0 questions after the run",
    },
  ]);
  expect(body.runs[0].rejections[0]).toEqual({
    gate: "grounding",
    reason: expect.stringContaining("not in the section"),
    candidate: invented,
  });
});

test("operations reads the generation runs in pages, with the totals of all runs", async () => {
  const app = testApp({
    client: fakeClient(() => JSON.stringify({ questions: [{ prompt: "?" }] })),
  });
  const { slug } = await app.registerAnnex("harbor-lofts");
  const insert = (table: string, columns: string, values: string) =>
    app.deps.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120)
      INSERT INTO ${table} (${columns}) SELECT ${values} FROM n`);
  insert(
    "generation_runs",
    "id, document_id, strategy, status, accepted, started_at",
    "1000 + i, 1, 'by_risk', 'completed', 1, '2026-06-02'",
  );
  insert(
    "generation_rejections",
    "run_id, gate, reason, candidate, created_at",
    "1000 + i, iif(i > 100, 'numbers', 'duplicate'), 'reason ' || i, '{}', '2026-06-02'",
  );
  const read = async (query = "") => app.ops("GET", `/api/buildings/${slug}/generations${query}`);

  const { body: first } = await read();
  const ids = (page: { runs: { id: number }[] }) => page.runs.map(({ id }) => id);
  expect(ids(first)).toEqual(Array.from({ length: 25 }, (_, index) => 1120 - index));
  expect(first.runs[0].rejections).toEqual([
    { gate: "numbers", reason: "reason 120", candidate: {} },
  ]);
  expect(first.nextCursor).toBe(1096);
  expect(first.totals).toEqual({
    accepted: 120,
    rejected: [
      { gate: "duplicate", count: 100, example: { reason: "reason 100", candidate: {} } },
      { gate: "numbers", count: 20, example: { reason: "reason 120", candidate: {} } },
    ],
  });

  // Another building does not change the numbers.
  const other = await app.registerAnnex("pine-court");
  const { body: pine } = await app.ops("GET", `/api/buildings/${other.slug}/generations`);
  expect(pine.totals).toMatchObject({ accepted: 0, rejected: [] });
  expect((await read()).body.totals).toEqual(first.totals);

  const { body: second } = await read(`?limit=100&cursor=${first.nextCursor}`);
  expect(ids(second)).toHaveLength(96); // The run of the registration is the last one.
  expect(ids(second)[0]).toBe(1095);
  expect(second.nextCursor).toBeNull();
  expect(second.totals).toEqual(first.totals);
  for (const query of ["?limit=0", "?limit=101", "?cursor=x", "?page=2"]) {
    expect((await read(query)).status).toBe(400);
  }
});

test("the operations routes need the token", async () => {
  const { call, slug, invite } = await setup();
  const guestToken = await invite(slug);
  for (const [method, path] of [
    ["GET", `/api/buildings/${slug}/attempts`],
    ["GET", `/api/buildings/${slug}/missed-questions`],
    ["GET", `/api/buildings/${slug}/questions`],
    ["GET", `/api/buildings/${slug}/generations`],
    ["GET", `/api/buildings/${slug}/invites`],
    ["POST", "/api/questions/1/retire"],
    ["POST", "/api/invites/1/revoke"],
  ] as const) {
    expect((await call(method, path)).status).toBe(401);
    expect((await call(method, path, guestToken)).status).toBe(401);
  }
});
