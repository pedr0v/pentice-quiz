import { describe, expect, test } from "vitest";
import { createAttempt, saveAnswer } from "../../src/attempts/attempts.ts";
import { getBuilding } from "../../src/db/buildings.ts";
import { type Database, execute, queryAll, queryOne } from "../../src/db/database.ts";
import {
  answerAll,
  completeAttempt,
  databaseWithHarbor,
  invite,
  NOW,
  RULES,
} from "../support/fixtures.ts";

const SUBMITTED = "(SELECT id FROM attempts WHERE status = 'submitted')";
const OPEN = "(SELECT id FROM attempts WHERE status = 'in_progress')";
const SCORE = "final_score = 4, passed = 1, submitted_at = 'now'";
/** Copies the submitted attempt. The values replace the first columns and the status. */
const COPY_ATTEMPT = `INSERT INTO attempts SELECT 'copy', building_id, document_id, invite_id,
  guest_ref, 9, strategy, question_count, status, points_max, pass_threshold, weight_growth,
  final_score, passed, started_at, expires_at, submitted_at FROM attempts WHERE id = ${SUBMITTED}`;

/** Copies the open handoff of GUEST-1. */
const COPY_HANDOFF = `INSERT INTO rule_handoffs (building_id, guest_ref, from_delivery_id,
    document_id, fingerprint, changes, text, created_at, discarded_at)
  SELECT building_id, guest_ref, from_delivery_id, document_id, fingerprint, changes, text,
    created_at, discarded_at FROM rule_handoffs WHERE discarded_at IS NULL`;

/** For each trigger: a statement that it must stop, and its message. */
const CASES: Record<string, [sql: string, message: string]> = {
  documents_no_update: ["UPDATE documents SET markdown = 'x'", "a document version is immutable"],
  documents_no_delete: ["DELETE FROM documents", "a document version is never deleted"],
  generation_runs_closed_is_immutable: [
    "UPDATE generation_runs SET accepted = 9 WHERE status = 'completed'",
    "a finished generation run is immutable",
  ],
  questions_content_is_immutable: [
    `UPDATE questions SET correct_option_ids = '["a"]'`,
    "question content is immutable",
  ],
  questions_retire_once: [
    "UPDATE questions SET retired_at = NULL, retired_reason = NULL WHERE retired_at IS NOT NULL",
    "a retired question stays retired",
  ],
  questions_no_delete: ["DELETE FROM questions", "a question is never deleted"],
  document_questions_no_update: [
    "UPDATE document_questions SET section = 'x'",
    "a bank link is immutable",
  ],
  document_questions_no_delete: ["DELETE FROM document_questions", "a bank link is never deleted"],
  invites_identity_is_immutable: [
    "UPDATE invites SET guest_ref = 'OTHER'",
    "an invite can only be revoked",
  ],
  invites_revoke_once: [
    "UPDATE invites SET revoked_at = NULL WHERE revoked_at IS NOT NULL",
    "a revoked invite stays revoked",
  ],
  invites_no_delete: ["DELETE FROM invites", "an invite is never deleted"],
  attempts_start_in_progress: [COPY_ATTEMPT, "a new attempt must be in progress"],
  attempts_closed_is_immutable: [
    `UPDATE attempts SET final_score = 4 WHERE id = ${SUBMITTED}`,
    "a closed attempt is immutable",
  ],
  attempts_identity_is_immutable: [
    `UPDATE attempts SET pass_threshold = 0 WHERE id = ${OPEN}`,
    "the identity and the rules of an attempt are immutable",
  ],
  attempts_submit_needs_all_answers: [
    `UPDATE attempts SET status = 'submitted', ${SCORE} WHERE id = ${OPEN}`,
    "an attempt needs a scored answer for each question before submit",
  ],
  attempts_no_delete: ["DELETE FROM attempts", "an attempt is never deleted"],
  attempt_questions_insert_only_in_progress: [
    `INSERT INTO attempt_questions SELECT ${SUBMITTED}, 5, max(id), 1 FROM questions`,
    "the question set of a closed attempt is immutable",
  ],
  attempt_questions_stay_in_the_set: [
    `INSERT INTO attempt_questions SELECT ${OPEN}, 6, max(id), 1 FROM questions`,
    "the position is outside the question set of the attempt",
  ],
  attempt_questions_no_update: [
    "UPDATE attempt_questions SET weight = 9",
    "the question set of an attempt is immutable",
  ],
  attempt_questions_no_delete: [
    "DELETE FROM attempt_questions",
    "the question set of an attempt is immutable",
  ],
  answers_insert_only_in_progress: [
    `INSERT INTO answers VALUES (${SUBMITTED}, 5, '["a"]', NULL, NULL, 'now')`,
    "the answers of a closed attempt are immutable",
  ],
  answers_update_only_in_progress: [
    `UPDATE answers SET points = 4 WHERE attempt_id = ${SUBMITTED}`,
    "the answers of a closed attempt are immutable",
  ],
  answers_no_delete: ["DELETE FROM answers", "an answer is never deleted"],
  rule_deliveries_no_update: [
    "UPDATE rule_deliveries SET created_at = 'later'",
    "a delivery is immutable",
  ],
  rule_deliveries_no_delete: ["DELETE FROM rule_deliveries", "a delivery is never deleted"],
  rule_deliveries_not_from_a_discard: [
    `INSERT INTO rule_deliveries (building_id, guest_ref, document_id, channel, is_assumed,
       previous_delivery_id, handoff_id, fingerprint, changes, created_at)
     SELECT building_id, guest_ref, document_id, 'update', 0, from_delivery_id, id, fingerprint,
       changes, 'now' FROM rule_handoffs WHERE discarded_at IS NOT NULL`,
    "a discarded handoff makes no delivery",
  ],
  rule_handoffs_one_open: [
    COPY_HANDOFF.replace("discarded_at FROM", "NULL FROM"),
    "a booking has one open handoff at most",
  ],
  rule_handoffs_content_is_immutable: [
    "UPDATE rule_handoffs SET text = 'x'",
    "a handoff can only be discarded",
  ],
  rule_handoffs_discard_once: [
    "UPDATE rule_handoffs SET discarded_at = NULL WHERE discarded_at IS NOT NULL",
    "a closed handoff stays closed",
  ],
  rule_handoffs_no_delete: ["DELETE FROM rule_handoffs", "a handoff is never deleted"],
};

/** A submitted attempt, an open one with an answer, and one closed row for each other rule. */
function setup(): Database {
  const { db, building } = databaseWithHarbor();
  const guest = invite(db, building);
  completeAttempt(db, guest);
  const { attemptId } = createAttempt(db, RULES, NOW, guest, { retake: true });
  saveAnswer(db, NOW, guest, attemptId, { position: 0, optionIds: ["a"] });
  invite(db, building, "GUEST-2");
  db.exec("UPDATE invites SET revoked_at = 'now' WHERE guest_ref = 'GUEST-2'");
  db.exec(`UPDATE questions SET retired_at = 'now', retired_reason = 'Unclear rule'
    WHERE id = (SELECT max(id) FROM questions)`);
  db.exec(`INSERT INTO generation_runs (document_id, strategy, status, started_at)
    VALUES (1, 'by_section', 'completed', 'now')`);
  // GUEST-1 has one discarded handoff and one open handoff.
  for (const discardedAt of ["'now'", "NULL"]) {
    db.exec(`INSERT INTO rule_handoffs (building_id, guest_ref, from_delivery_id, document_id,
        fingerprint, changes, text, created_at, discarded_at)
      VALUES (1, 'GUEST-1', 1, 1, 'f', '[{}]', 'text', 'now', ${discardedAt})`);
  }
  return db;
}

test("each trigger of the schema has a case in this file", () => {
  const triggers = queryAll<{ name: string }>(
    setup(),
    "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
  );
  expect(triggers.map(({ name }) => name)).toEqual(Object.keys(CASES).toSorted());
});

test.each(Object.entries(CASES))("%s", (name, [sql, message]) => {
  const db = setup();
  expect(() => execute(db, sql)).toThrow(message);
  // Without the trigger, the statement passes or fails for another reason.
  db.exec(`DROP TRIGGER ${name}`);
  let other = "";
  try {
    execute(db, sql);
  } catch (error) {
    other = (error as Error).message;
  }
  expect(other).not.toBe(message);
});

test("an answer cannot move from an open attempt into an expired one", () => {
  const db = setup();
  const guest = invite(db, getBuilding(db, 1), "GUEST-3");
  createAttempt(db, RULES, NOW, guest, { retake: false });
  db.exec("UPDATE attempts SET status = 'expired' WHERE guest_ref = 'GUEST-3'");
  const move = `UPDATE answers SET attempt_id = (SELECT id FROM attempts WHERE status = 'expired')
    WHERE attempt_id = ${OPEN}`;
  expect(() => execute(db, move)).toThrow("the answers of a closed attempt are immutable");
});

describe("the submit of an attempt with a retired question", () => {
  const REFUSED = "an attempt needs a scored answer for each question before submit";

  /** An open attempt. The answers after position 0 have points, and position 0 has none. */
  function openAttempt() {
    const db = setup();
    const guest = invite(db, getBuilding(db, 1), "GUEST-3");
    const { attemptId } = createAttempt(db, RULES, NOW, guest, { retake: false });
    const setAnswer = (values: string, positions: string) =>
      db.exec(`UPDATE answers SET ${values} WHERE attempt_id = '${attemptId}'
        AND position ${positions}`);
    const retire = (reason: string, positions: string) =>
      db.exec(`UPDATE questions SET retired_at = 'now', retired_reason = '${reason}' WHERE id IN
        (SELECT question_id FROM attempt_questions WHERE attempt_id = '${attemptId}'
         AND position ${positions}) AND retired_at IS NULL`);
    const submit = () =>
      execute(db, `UPDATE attempts SET status = 'submitted', ${SCORE} WHERE id = '${attemptId}'`);
    const answer = () => {
      answerAll(db, guest, attemptId);
      setAnswer("points = 4, outcome = 'correct'", "> 0");
    };
    return { answer, setAnswer, retire, submit };
  }

  test("needs the outcome void for its answer", () => {
    const { answer, setAnswer, retire, submit } = openAttempt();
    answer();
    retire("Unclear rule", "= 0");
    expect(submit).toThrow(REFUSED);
    setAnswer("outcome = 'void'", "= 0");
    expect(submit).not.toThrow();
    expect(() => setAnswer("points = 4", "= 1")).toThrow("closed attempt");
  });

  test("does not accept the outcome void for an active question", () => {
    const { answer, setAnswer, submit } = openAttempt();
    answer();
    setAnswer("outcome = 'void'", "= 0");
    expect(submit).toThrow(REFUSED);
  });

  test("needs the outcome void also for the reason rule_changed", () => {
    const { answer, setAnswer, retire, submit } = openAttempt();
    answer();
    retire("rule_changed", "= 0");
    expect(submit).toThrow(REFUSED);
    setAnswer("outcome = 'void'", "= 0");
    expect(submit).not.toThrow();
  });

  test("needs one or more scored answers", () => {
    const { retire, submit } = openAttempt();
    // Each question is void and has no answer, so no question of the set needs one.
    retire("Unclear rule", ">= 0");
    expect(submit).toThrow(REFUSED);
  });
});

test("only a void answer has an outcome without points", () => {
  const db = setup();
  const change = (values: string) => () =>
    execute(db, `UPDATE answers SET ${values} WHERE attempt_id = ${OPEN}`);
  expect(change("outcome = 'wrong'")).toThrow("CHECK");
  expect(change("points = 4")).toThrow("CHECK");
  expect(change("points = 4, outcome = 'void'")).toThrow("CHECK");
  expect(change("outcome = 'void'")).not.toThrow();
});

test("REPLACE does not pass a rule", () => {
  const db = setup();
  const replace = (table: string) => `INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}
    ${table === "attempt_questions" ? `WHERE attempt_id = ${OPEN}` : ""} LIMIT 1`;
  expect(() => execute(db, replace("questions"))).toThrow("never deleted");
  expect(() => execute(db, replace("attempt_questions"))).toThrow("immutable");
});

describe("the deliveries of a booking", () => {
  const add = (values: Record<string, string>) => {
    const row = {
      building_id: "1",
      guest_ref: "'GUEST-1'",
      document_id: "1",
      channel: "'page'",
      is_assumed: "0",
      previous_delivery_id: "1",
      fingerprint: "'f'",
      changes: "'[{}]'",
      created_at: "'now'",
      ...values,
    };
    return `INSERT INTO rule_deliveries (${Object.keys(row).join()})
      VALUES (${Object.values(row).join()})`;
  };
  const UPDATE = { channel: "'update'", handoff_id: "2" };

  test("are one chain", () => {
    const db = setup();
    expect(() => execute(db, add({ previous_delivery_id: "NULL" }))).toThrow("UNIQUE");
    // The first delivery of GUEST-2 has the ID 2.
    expect(() => execute(db, add({ previous_delivery_id: "2" }))).toThrow("FOREIGN KEY");
    execute(db, add({}));
    expect(() => execute(db, add({}))).toThrow("UNIQUE");
    expect(() => execute(db, add({ previous_delivery_id: "3" }))).not.toThrow();
  });

  test("have one delivery at most for each handoff", () => {
    const db = setup();
    execute(db, add(UPDATE));
    expect(() => execute(db, add({ ...UPDATE, previous_delivery_id: "3" }))).toThrow("UNIQUE");
    const discard = "UPDATE rule_handoffs SET discarded_at = 'now' WHERE id = 2";
    expect(() => execute(db, discard)).toThrow("a closed handoff stays closed");
    // The handoff is closed, so the booking can have a new one.
    expect(() => execute(db, COPY_HANDOFF)).not.toThrow();
  });

  test.each([
    ["an update without a handoff", { channel: "'update'" }],
    ["a page delivery with a handoff", { handoff_id: "2" }],
    ["a page delivery without its changes", { changes: "NULL" }],
    ["a page delivery with an empty list", { changes: "'[]'" }],
    ["a page delivery without its fingerprint", { fingerprint: "NULL" }],
    ["an assumed page delivery", { is_assumed: "1" }],
    ["a message with changes", { channel: "'message'" }],
    ["an unknown channel", { channel: "'email'" }],
  ])("do not include %s", (_, values) => {
    expect(() => execute(setup(), add(values))).toThrow("CHECK");
  });

  test("do not include the handoff of another booking", () => {
    const other = add({ ...UPDATE, guest_ref: "'GUEST-2'", previous_delivery_id: "2" });
    expect(() => execute(setup(), other)).toThrow("FOREIGN KEY");
  });
});

test.each(["rowid = 99", "id = 99", "text = 'x'", "document_id = 2, discarded_at = 'now'"])(
  "a handoff does not accept the change %s",
  (values) => {
    const update = `UPDATE rule_handoffs SET ${values} WHERE discarded_at IS NULL`;
    expect(() => execute(setup(), update)).toThrow("a handoff can only be discarded");
  },
);

test.each([
  ["a date that is not in the calendar", "arrival_date = '2027-02-30'"],
  ["a date with a time", "departure_date = '2027-02-01T10:00:00Z'"],
  ["an arrival after the departure", "arrival_date = '2027-02-02', departure_date = '2027-02-01'"],
  ["an unknown value of a fact", "has_car = 'maybe'"],
])("a booking does not accept %s", (_, values) => {
  expect(() => execute(setup(), `UPDATE bookings SET ${values}`)).toThrow("CHECK");
});

test("one booking has one attempt in progress", () => {
  const db = setup();
  const second = COPY_ATTEMPT.replace("status, points_max", "'in_progress', points_max").replace(
    "final_score, passed, started_at, expires_at, submitted_at",
    "NULL, NULL, started_at, expires_at, NULL",
  );
  expect(() => execute(db, second)).toThrow("UNIQUE");
  expect(queryOne(db, "SELECT count(*) AS count FROM attempts")).toEqual({ count: 2 });
});
