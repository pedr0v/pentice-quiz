import { describe, expect, test } from "vitest";
import { createAttempt, saveAnswer, submitAttempt } from "../../src/attempts/attempts.ts";
import { type Database, queryAll } from "../../src/db/database.ts";
import { retireActiveQuestion } from "../../src/db/questions.ts";
import type { Invite } from "../../src/invites/invites.ts";
import { listGuestResults } from "../../src/operations/guest-results.ts";
import {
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
