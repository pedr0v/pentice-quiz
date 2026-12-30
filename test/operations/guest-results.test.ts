import { describe, expect, test } from "vitest";
import {
  createAttempt,
  expireAttempts,
  saveAnswer,
  submitAttempt,
} from "../../src/attempts/attempts.ts";
import { type Database, execute, queryAll } from "../../src/db/database.ts";
import { retireActiveQuestion } from "../../src/db/questions.ts";
import type { Invite } from "../../src/invites/invites.ts";
import { listGuestResults } from "../../src/operations/guest-results.ts";
import {
  addBuilding,
  answerAll,
  completeAttempt,
  correctOptions,
  databaseWithHarbor,
  invite,
  NOW,
  RULES,
} from "../support/fixtures.ts";

const questionsOf = (db: Database, attemptId: string) =>
  queryAll<{ id: number }>(
    db,
    "SELECT question_id AS id FROM attempt_questions WHERE attempt_id = :attemptId ORDER BY position",
    { attemptId },
  ).map(({ id }) => id);

const resultOf = (db: Database, { buildingId }: Invite) =>
  listGuestResults(db, buildingId, { limit: 1 }).guests[0]!;
const missedBy = (db: Database, guest: Invite) =>
  resultOf(db, guest)
    .missedRules.map(({ questionId }) => questionId)
    .toSorted((a, b) => a - b);

describe("the missed rules of a guest", () => {
  test("stay after a clean retake that does not ask them again", () => {
    const { db, building } = databaseWithHarbor();
    const guest = invite(db, building);
    const missed = questionsOf(db, completeAttempt(db, guest, { wrong: [0, 1, 2, 3, 4, 5] }));
    // A retake with 5 questions cannot ask all 6 missed rules again.
    const rules = { ...RULES, quizLength: 5 };
    const { attemptId } = createAttempt(db, rules, NOW, guest, { retake: true });
    answerAll(db, guest, attemptId);
    submitAttempt(db, NOW, guest, attemptId);

    const asked = questionsOf(db, attemptId);
    const open = missed.filter((id) => !asked.includes(id)).toSorted((a, b) => a - b);
    expect(open.length).toBeGreaterThan(0);
    expect(missedBy(db, guest)).toEqual(open);
    // The score and the badge stay from the latest attempt.
    expect(resultOf(db, guest)).toMatchObject({ latest: { percentage: 100, passed: true } });
  });

  test("go away after a retake that answers them right", () => {
    // The retake needs 5 questions: the 3 missed ones and the 2 new ones of this bank.
    const { db, building } = databaseWithHarbor(8);
    const guest = invite(db, building);
    completeAttempt(db, guest, { wrong: [0, 1, 2] });
    expect(missedBy(db, guest)).toHaveLength(3);
    completeAttempt(db, guest, { retake: true });
    expect(missedBy(db, guest)).toEqual([]);
  });

  test("have a miss of a retake, one time for each question", () => {
    const { db, building } = databaseWithHarbor(8);
    const guest = invite(db, building);
    const first = questionsOf(db, completeAttempt(db, guest, { wrong: [0, 1, 2] }));
    const second = questionsOf(
      db,
      completeAttempt(db, guest, { retake: true, wrong: [0, 1, 2, 3, 4] }),
    );
    expect(second).toEqual(expect.arrayContaining(first.slice(0, 3)));
    expect(missedBy(db, guest)).toEqual(second.toSorted((a, b) => a - b));
  });

  test("have no question that is retired now, also after a clean retake", () => {
    const { db, building } = databaseWithHarbor();
    const guest = invite(db, building);
    const missed = questionsOf(db, completeAttempt(db, guest, { wrong: [0, 1, 2] })).slice(0, 3);
    expect(missedBy(db, guest)).toHaveLength(3);
    retireActiveQuestion(db, NOW, missed[0]!, "Two options are true");
    retireActiveQuestion(db, NOW, missed[1]!, "rule_changed");
    expect(missedBy(db, guest)).toEqual([missed[2]]);
    completeAttempt(db, guest, { retake: true });
    expect(missedBy(db, guest)).not.toEqual(expect.arrayContaining([missed[0]]));
    expect(missedBy(db, guest)).not.toEqual(expect.arrayContaining([missed[1]]));
  });

  test("have no question that was void in the retake", () => {
    const { db, building } = databaseWithHarbor(8);
    const guest = invite(db, building);
    const [removed] = questionsOf(db, completeAttempt(db, guest, { wrong: [0, 1, 2] }));
    const { attemptId } = createAttempt(db, RULES, NOW, guest, { retake: true });
    answerAll(db, guest, attemptId);
    retireActiveQuestion(db, NOW, removed!, "Two options are true");
    submitAttempt(db, NOW, guest, attemptId);
    expect(missedBy(db, guest)).toEqual([]);
  });
});

describe("two guests with the same booking code in two buildings", () => {
  function setup() {
    const { db, building: harbor } = databaseWithHarbor(6);
    const pine = addBuilding(db, "pine-court", 6);
    return { db, harbor, pine, guest: invite(db, harbor), namesake: invite(db, pine) };
  }
  const ALL = [0, 1, 2, 3, 4, 5];

  test("a retake of another guest does not remove a missed rule", () => {
    const { db, harbor, guest } = setup();
    const other = invite(db, harbor, "GUEST-2");
    completeAttempt(db, guest, { wrong: ALL });
    completeAttempt(db, other, { wrong: ALL });
    completeAttempt(db, other, { retake: true });
    const { guests } = listGuestResults(db, harbor.id, { limit: 9 });
    const missed = guests.map(({ guestRef, missedRules }) => [guestRef, missedRules.length]);
    expect(missed.toSorted()).toEqual([
      ["GUEST-1", 6],
      ["GUEST-2", 0],
    ]);
  });

  test("an attempt in the other building does not remove a missed rule", () => {
    const { db, guest, namesake } = setup();
    const missed = questionsOf(db, completeAttempt(db, guest, { wrong: ALL }));
    completeAttempt(db, namesake, { wrong: ALL });
    const { attemptId } = createAttempt(db, RULES, NOW, namesake, { retake: true });
    // The app never asks a question of another building, but no constraint forbids it.
    db.exec("DROP TRIGGER attempt_questions_no_update");
    execute(
      db,
      "UPDATE attempt_questions SET question_id = :id WHERE attempt_id = :attemptId AND position = 0",
      { id: missed[0]!, attemptId },
    );
    answerAll(db, namesake, attemptId);
    submitAttempt(db, NOW, namesake, attemptId);
    expect(missedBy(db, guest)).toEqual(missed.toSorted((a, b) => a - b));
  });

  test("an open retake does not remove a missed rule", () => {
    const { db, guest } = setup();
    const missed = questionsOf(db, completeAttempt(db, guest, { wrong: ALL }));
    const { attemptId } = createAttempt(db, RULES, NOW, guest, { retake: true });
    answerAll(db, guest, attemptId);
    expect(missedBy(db, guest)).toEqual(missed.toSorted((a, b) => a - b));
  });

  test("the list of a building has only its own guests", () => {
    const { db, harbor, pine, guest, namesake } = setup();
    invite(db, pine, "PINE-1");
    completeAttempt(db, guest, { wrong: [0] });
    completeAttempt(db, namesake);
    const page = listGuestResults(db, harbor.id, { limit: 9 });
    expect(page.guests).toMatchObject([
      { guestRef: "GUEST-1", missedRules: [{ outcome: "wrong" }], earlier: [] },
    ]);
    expect(page.totals).toEqual({ guests: 1, finished: 1, passedFirstTry: 1 });
    expect(listGuestResults(db, pine.id, { limit: 9 }).totals).toMatchObject({ guests: 2 });
  });

  test("an attempt that ran out of time is not the first try", () => {
    const { db, harbor, guest } = setup();
    createAttempt(db, RULES, NOW, guest, { retake: false });
    expireAttempts(db, new Date(NOW.getTime() + 73 * 60 * 60 * 1000));
    completeAttempt(db, guest);
    expect(listGuestResults(db, harbor.id, { limit: 9 }).totals).toEqual({
      guests: 1,
      finished: 1,
      passedFirstTry: 1,
    });
  });
});

test("the count of the answers leaves out a void question, as the review of the guest", () => {
  const { db, building } = databaseWithHarbor();
  const guest = invite(db, building);
  const { attemptId } = createAttempt(db, RULES, NOW, guest, { retake: false });
  for (const position of [0, 1, 2, 3, 4]) {
    const optionIds = correctOptions(db, attemptId, position);
    saveAnswer(db, NOW, guest, attemptId, { position, optionIds });
  }
  expect(resultOf(db, guest).latest).toMatchObject({ answered: 5, questions: 6 });
  const questions = questionsOf(db, attemptId);
  retireActiveQuestion(db, NOW, questions[5]!, "Two options are true");
  expect(resultOf(db, guest).latest).toMatchObject({ answered: 5, questions: 5 });
  retireActiveQuestion(db, NOW, questions[0]!, "Two options are true");
  expect(resultOf(db, guest).latest).toMatchObject({ answered: 4, questions: 4 });
});
