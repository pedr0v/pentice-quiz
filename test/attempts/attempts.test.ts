import { describe, expect, test } from "vitest";
import {
  createAttempt,
  expireAttempts,
  saveAnswer,
  submitAttempt,
  viewAttempt,
  viewInvite,
} from "../../src/attempts/attempts.ts";
import { type Building } from "../../src/db/buildings.ts";
import { type Database, execute, queryAll, queryOne } from "../../src/db/database.ts";
import { weightAt } from "../../src/domain/scoring.ts";
import type { AppError } from "../../src/errors.ts";
import type { Invite } from "../../src/invites/invites.ts";
import {
  addBuilding,
  correctOptions,
  databaseWithHarbor,
  invite,
  LATER,
  NOW,
  RULES,
  wrongOption,
} from "../support/fixtures.ts";

function start(db: Database, guest: Invite, retake = false) {
  return createAttempt(db, RULES, NOW, guest, { retake });
}

/** Answers all questions. The positions in `wrong` get a wrong option. */
function answerAll(db: Database, guest: Invite, attemptId: string, wrong: number[] = []) {
  for (const { position } of viewAttempt(db, NOW, guest, attemptId).questions) {
    const optionIds = wrong.includes(position)
      ? [wrongOption(db, attemptId, position)]
      : correctOptions(db, attemptId, position);
    saveAnswer(db, NOW, guest, attemptId, { position, optionIds });
  }
}

function complete(db: Database, guest: Invite, retake = false, wrong: number[] = []): string {
  const { attemptId } = start(db, guest, retake);
  answerAll(db, guest, attemptId, wrong);
  submitAttempt(db, NOW, guest, attemptId);
  return attemptId;
}

function errorOf(run: () => unknown): AppError {
  try {
    run();
  } catch (error) {
    return error as AppError;
  }
  throw new Error("The function did not throw");
}

function setup(limit?: number) {
  const { db, building } = databaseWithHarbor(limit);
  return { db, building, guest: invite(db, building) };
}

describe("createAttempt", () => {
  test("freezes 6 questions from 6 sections, the weights and the rules", () => {
    const { db, building, guest } = setup();
    const { attemptId, created } = start(db, guest);
    expect(created).toBe(true);
    const weights = queryAll<{ weight: number }>(
      db,
      "SELECT weight FROM attempt_questions ORDER BY position",
    ).map(({ weight }) => weight);
    expect(weights).toEqual([0, 1, 2, 3, 4, 5].map((position) => weightAt(position)));
    expect(
      queryOne(db, "SELECT * FROM attempts WHERE id = :attemptId", { attemptId }),
    ).toMatchObject({
      document_id: building.currentDocumentId,
      invite_id: guest.id,
      guest_ref: "GUEST-1",
      attempt_number: 1,
      points_max: 4,
      pass_threshold: 0.7,
      weight_growth: 0.1,
      expires_at: "2026-06-04T12:00:00.000Z",
    });
  });

  test("a second creation returns the attempt in progress with its answers", () => {
    const { db, guest } = setup();
    const { attemptId } = start(db, guest);
    saveAnswer(db, NOW, guest, attemptId, { position: 0, optionIds: ["a"] });
    expect(start(db, guest)).toEqual({ attemptId, created: false });
    expect(viewAttempt(db, NOW, guest, attemptId).questions[0]!.selectedOptionIds).toEqual(["a"]);
  });

  test("two invites of one booking share the attempt and the attempt limit", () => {
    const { db, building, guest } = setup();
    const resend = invite(db, building);
    const { attemptId } = start(db, guest);
    expect(start(db, resend)).toEqual({ attemptId, created: false });
    answerAll(db, resend, attemptId);
    submitAttempt(db, NOW, guest, attemptId);
    complete(db, resend, true);
    complete(db, guest, true);
    expect(errorOf(() => start(db, resend, true))).toMatchObject({
      status: 409,
      code: "attempt_limit_reached",
    });
    expect(viewInvite(db, RULES, NOW, resend).attemptsRemaining).toBe(0);
  });

  test("after a submit, only a retake starts a new attempt", () => {
    const { db, guest } = setup();
    const first = complete(db, guest);
    const before = viewAttempt(db, NOW, guest, first);
    expect(errorOf(() => start(db, guest))).toMatchObject({
      status: 409,
      code: "already_submitted",
      details: { attemptId: first },
    });

    const second = complete(db, guest, true, [0]);
    expect(viewAttempt(db, NOW, guest, second).attemptNumber).toBe(2);
    expect(viewAttempt(db, NOW, guest, first)).toEqual(before);
  });

  test("a bank with 5 questions gives a quiz of 5, and a bank with 4 is not ready", () => {
    const five = setup(5);
    const { attemptId } = start(five.db, five.guest);
    expect(viewAttempt(five.db, NOW, five.guest, attemptId).questions).toHaveLength(5);

    const four = setup(4);
    expect(errorOf(() => start(four.db, four.guest))).toMatchObject({
      status: 503,
      code: "quiz_not_ready",
      retryAfterSeconds: 30,
    });
  });
});

describe("saveAnswer", () => {
  test("replaces an answer while the attempt is in progress", () => {
    const { db, guest } = setup();
    const { attemptId } = start(db, guest);
    saveAnswer(db, NOW, guest, attemptId, { position: 1, optionIds: ["a"] });
    saveAnswer(db, NOW, guest, attemptId, { position: 1, optionIds: ["b"] });
    expect(viewAttempt(db, NOW, guest, attemptId).questions[1]!.selectedOptionIds).toEqual(["b"]);
  });

  test("rejects a second option on a single-answer question", () => {
    const { db, guest } = setup();
    const { attemptId } = start(db, guest);
    const single = viewAttempt(db, NOW, guest, attemptId).questions.find(
      ({ multiple }) => !multiple,
    )!;
    const input = { position: single.position, optionIds: ["a", "b"] as ("a" | "b")[] };
    expect(errorOf(() => saveAnswer(db, NOW, guest, attemptId, input)).code).toBe(
      "single_answer_only",
    );
  });

  test("rejects an unknown position", () => {
    const { db, guest } = setup();
    const { attemptId } = start(db, guest);
    const input = { position: 6, optionIds: ["a"] as "a"[] };
    expect(errorOf(() => saveAnswer(db, NOW, guest, attemptId, input)).status).toBe(404);
  });
});

describe("submitAttempt", () => {
  test("stores the weighted score and the outcome of each answer", () => {
    const { db, guest } = setup();
    const attemptId = complete(db, guest, false, [5]);
    // Weights 1 to 1.61051: the sum is 7.71561. Only the last question is wrong.
    const expected = (4 * (7.71561 - 1.61051)) / 7.71561;
    const view = viewAttempt(db, NOW, guest, attemptId);
    expect(view).toMatchObject({
      status: "submitted",
      result: { maxScore: 4, percentage: 79.1, passed: true, passThreshold: 0.7 },
    });
    if (!("result" in view)) throw new Error("The result is missing");
    expect(view.result.finalScore).toBeCloseTo(expected, 10);
    expect(view.result.questions.map(({ outcome }) => outcome)).toEqual([
      "correct",
      "correct",
      "correct",
      "correct",
      "correct",
      "wrong",
    ]);
  });

  test("a missing answer blocks the submit and keeps the attempt open", () => {
    const { db, guest } = setup();
    const { attemptId } = start(db, guest);
    saveAnswer(db, NOW, guest, attemptId, { position: 0, optionIds: ["a"] });
    expect(errorOf(() => submitAttempt(db, NOW, guest, attemptId))).toMatchObject({
      status: 422,
      details: { missingPositions: [1, 2, 3, 4, 5] },
    });
    expect(viewAttempt(db, NOW, guest, attemptId).status).toBe("in_progress");
  });

  test("a second submit keeps the stored result", () => {
    const { db, guest } = setup();
    const attemptId = complete(db, guest);
    const before = viewAttempt(db, NOW, guest, attemptId);
    submitAttempt(db, LATER, guest, attemptId);
    expect(viewAttempt(db, NOW, guest, attemptId)).toEqual(before);
  });

  test("an answer after the submit gives 409", () => {
    const { db, guest } = setup();
    const attemptId = complete(db, guest);
    const input = { position: 0, optionIds: ["a"] as "a"[] };
    expect(errorOf(() => saveAnswer(db, NOW, guest, attemptId, input))).toMatchObject({
      status: 409,
      code: "attempt_closed",
    });
  });
});

test("another booking and the same booking code in another building cannot read an attempt", () => {
  const { db, building, guest } = setup();
  const { attemptId } = start(db, guest);
  const otherBuilding: Building = addBuilding(db, "pine-court");
  for (const other of [invite(db, building, "GUEST-2"), invite(db, otherBuilding, "GUEST-1")]) {
    expect(errorOf(() => viewAttempt(db, NOW, other, attemptId)).status).toBe(404);
    expect(errorOf(() => submitAttempt(db, NOW, other, attemptId)).status).toBe(404);
  }
});

describe("an attempt after its expiry", () => {
  const EXPIRY = new Date("2026-06-04T12:00:00.000Z"); // 72 hours after NOW
  const JUST_BEFORE = new Date(EXPIRY.getTime() - 1);

  test("is closed on each access, without a score", () => {
    const { db, guest } = setup();
    const { attemptId } = start(db, guest);
    answerAll(db, guest, attemptId);
    expect(viewAttempt(db, JUST_BEFORE, guest, attemptId).status).toBe("in_progress");

    const input = { position: 0, optionIds: ["a"] as "a"[] };
    const closed = { status: 409, code: "attempt_closed" };
    expect(errorOf(() => submitAttempt(db, EXPIRY, guest, attemptId))).toMatchObject(closed);
    expect(errorOf(() => saveAnswer(db, EXPIRY, guest, attemptId, input))).toMatchObject(closed);
    const view = viewAttempt(db, EXPIRY, guest, attemptId);
    expect(view.status).toBe("expired");
    expect(view).not.toHaveProperty("result");
  });

  test("does not use one of the 3 attempts, and the guest needs no retake flag", () => {
    const { db, guest } = setup();
    const { attemptId } = start(db, guest);
    expect(viewInvite(db, RULES, EXPIRY, guest)).toMatchObject({
      currentAttempt: null,
      attemptsRemaining: 3,
    });
    const next = createAttempt(db, RULES, EXPIRY, guest, { retake: false });
    expect(next).toMatchObject({ created: true });
    expect(next.attemptId).not.toBe(attemptId);
    expect(viewAttempt(db, EXPIRY, guest, next.attemptId).attemptNumber).toBe(2);
  });

  test("is closed by the recurring job, and a submitted attempt stays submitted", () => {
    const { db, building, guest } = setup();
    complete(db, guest);
    start(db, invite(db, building, "GUEST-2"));
    const states = () => queryAll(db, "SELECT guest_ref, status FROM attempts ORDER BY guest_ref");
    expireAttempts(db, JUST_BEFORE);
    expect(states()).toMatchObject([{ status: "submitted" }, { status: "in_progress" }]);
    expireAttempts(db, EXPIRY);
    expect(states()).toMatchObject([{ status: "submitted" }, { status: "expired" }]);
  });
});

test("by_past_mistakes ignores a miss rate with few answers", () => {
  const { db, building, guest } = setup();
  const first = complete(db, guest, false, [0]);
  const missed = viewAttempt(db, NOW, guest, first).questions[0]!.prompt;
  const lastPrompt = (missedMinAnswers: number, guestRef: string) => {
    const other = invite(db, building, guestRef);
    const options = { retake: false, strategy: "by_past_mistakes" } as const;
    const { attemptId } = createAttempt(db, { ...RULES, missedMinAnswers }, NOW, other, options);
    return viewAttempt(db, NOW, other, attemptId).questions.at(-1)!.prompt;
  };
  // The most missed question comes last. Without miss rates, the last sections of the document
  // come last, and position 0 of a quiz never has a question on one of them.
  expect(lastPrompt(1, "GUEST-2")).toBe(missed);
  expect(lastPrompt(5, "GUEST-3")).not.toBe(missed);
});

test("viewInvite shows the current attempt and the attempts that remain", () => {
  const { db, guest } = setup();
  expect(viewInvite(db, RULES, NOW, guest)).toEqual({
    building: { name: "Harbor Lofts" },
    guestRef: "GUEST-1",
    quizLength: 6,
    ready: true,
    oftenMissed: [],
    currentAttempt: null,
    attemptsRemaining: 3,
  });
  const id = complete(db, guest);
  expect(viewInvite(db, RULES, NOW, guest)).toMatchObject({
    currentAttempt: { id, status: "submitted" },
    attemptsRemaining: 2,
  });
});

describe("the database blocks a change of frozen data", () => {
  const { db, guest } = setup();
  const submitted = complete(db, guest);
  start(db, guest, true);

  test.each([
    ["question content", "UPDATE questions SET prompt = 'x'"],
    ["the correct options", `UPDATE questions SET correct_option_ids = '["a"]'`],
    ["a deleted question", "DELETE FROM questions"],
    ["the question set", "UPDATE attempt_questions SET question_id = 1"],
    ["the weights", "UPDATE attempt_questions SET weight = 9"],
    ["a removed quiz question", "DELETE FROM attempt_questions"],
    ["the score", `UPDATE attempts SET final_score = 4 WHERE id = '${submitted}'`],
    ["the size of the question set", "UPDATE attempts SET question_count = 5"],
    ["a replaced question", "INSERT OR REPLACE INTO questions SELECT * FROM questions LIMIT 1"],
    [
      "a replaced quiz question",
      "INSERT OR REPLACE INTO attempt_questions SELECT * FROM attempt_questions WHERE attempt_id = (SELECT id FROM attempts WHERE status = 'in_progress') LIMIT 1",
    ],
    ["the pass threshold", "UPDATE attempts SET pass_threshold = 0 WHERE status = 'in_progress'"],
    ["a submitted answer", `UPDATE answers SET points = 4 WHERE attempt_id = '${submitted}'`],
    ["the document text", "UPDATE documents SET markdown = 'x'"],
    ["the booking of an invite", "UPDATE invites SET guest_ref = 'OTHER'"],
  ])("%s", (_, sql) => {
    expect(() => execute(db, sql)).toThrow(/immutable|never deleted|only be revoked/);
  });

  test("a question outside the question set", () => {
    const extra = `INSERT INTO attempt_questions SELECT id, 6, 1, 1 FROM attempts
      WHERE status = 'in_progress'`;
    expect(() => execute(db, extra)).toThrow("outside the question set");
  });

  test("a submit without a scored answer for each question", () => {
    const submit = `UPDATE attempts SET status = 'submitted', final_score = 4, passed = 1,
      submitted_at = 'now' WHERE status = 'in_progress'`;
    expect(() => execute(db, submit)).toThrow("a scored answer for each question");
  });

  test("a second attempt in progress for one booking", () => {
    const copy = `INSERT INTO attempts SELECT 'copy', building_id, document_id, invite_id, guest_ref,
      9, strategy, question_count, status, points_max, pass_threshold, weight_growth, NULL, NULL, started_at,
      expires_at, NULL FROM attempts WHERE status = 'in_progress'`;
    expect(() => execute(db, copy)).toThrow("UNIQUE");
  });
});
