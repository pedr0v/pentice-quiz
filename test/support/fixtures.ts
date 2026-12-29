import { type AnnexBuilding, annexMarkdown } from "../../eval/sets.ts";
import {
  createAttempt,
  type QuizRules,
  saveAnswer,
  submitAttempt,
  viewAttempt,
} from "../../src/attempts/attempts.ts";
import { type Building, saveHouseRules } from "../../src/db/buildings.ts";
import { type Database, openDatabase, queryOne } from "../../src/db/database.ts";
import { addQuestion } from "../../src/db/questions.ts";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import { seededRandom } from "../../src/domain/random.ts";
import type { OptionId } from "../../src/domain/question.ts";
import { loadSeedQuestions } from "../../src/generation/seed-bank.ts";
import { authenticateInvite, createInvite, type Invite } from "../../src/invites/invites.ts";

export const NOW = new Date("2026-06-01T12:00:00.000Z");
export const LATER = new Date("2026-06-02T12:00:00.000Z");

export const RULES: QuizRules = {
  passThreshold: 0.7,
  maxAttempts: 3,
  strategy: "by_section",
  quizLength: 6,
  attemptTtlHours: 72,
  missedMinAnswers: 5,
};

/** Registers an annex building with its seed bank. The limit makes a small bank. */
export function addBuilding(db: Database, name: AnnexBuilding, limit = Infinity): Building {
  const markdown = annexMarkdown(name);
  const rules = parseHouseRules(markdown)!;
  const { building } = saveHouseRules(db, {
    sourceUrl: `https://example.com/${name}.md`,
    markdown,
    rules,
    now: NOW,
  });
  for (const question of loadSeedQuestions(markdown, rules, { random: seededRandom("test") }).slice(
    0,
    limit,
  )) {
    addQuestion(db, question, {
      buildingId: building.id,
      documentId: building.currentDocumentId,
      runId: null,
      source: "seed",
      strategy: "by_section",
      now: NOW,
    });
  }
  return building;
}

export function databaseWithHarbor(limit?: number) {
  const db = openDatabase(":memory:");
  return { db, building: addBuilding(db, "harbor-lofts", limit) };
}

export function invite(db: Database, building: Building, guestRef = "GUEST-1"): Invite {
  const { token } = createInvite(db, NOW, {
    buildingId: building.id,
    guestRef,
    expiresAt: LATER,
  });
  return authenticateInvite(db, NOW, token);
}

/** Answers all questions. The positions in `wrong` get a wrong option. */
export function answerAll(db: Database, guest: Invite, attemptId: string, wrong: number[] = []) {
  for (const { position } of viewAttempt(db, NOW, guest, attemptId).questions) {
    const optionIds = wrong.includes(position)
      ? [wrongOption(db, attemptId, position)]
      : correctOptions(db, attemptId, position);
    saveAnswer(db, NOW, guest, attemptId, { position, optionIds });
  }
}

/** Runs one complete quiz and returns the ID of the submitted attempt. */
export function completeAttempt(
  db: Database,
  guest: Invite,
  { retake = false, wrong = [] }: { retake?: boolean; wrong?: number[] } = {},
): string {
  const { attemptId } = createAttempt(db, RULES, NOW, guest, { retake });
  answerAll(db, guest, attemptId, wrong);
  submitAttempt(db, NOW, guest, attemptId);
  return attemptId;
}

/** Reads the answer key from the database. The API does not show it before submit. */
export function correctOptions(db: Database, attemptId: string, position: number): OptionId[] {
  const row = queryOne<{ ids: string }>(
    db,
    `SELECT q.correct_option_ids AS ids FROM attempt_questions aq
     JOIN questions q ON q.id = aq.question_id
     WHERE aq.attempt_id = :attemptId AND aq.position = :position`,
    { attemptId, position },
  )!;
  return JSON.parse(row.ids);
}

/** One option that is not correct. */
export function wrongOption(db: Database, attemptId: string, position: number): OptionId {
  const correct = correctOptions(db, attemptId, position);
  return (["a", "b", "c", "d"] as const).find((id) => !correct.includes(id))!;
}
