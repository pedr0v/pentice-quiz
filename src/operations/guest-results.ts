import { type Database, queryAll, queryOne } from "../db/database.ts";
import type { AttemptStatus } from "../attempts/attempts.ts";
import { CURRENT_SECTION, IS_VOID } from "../db/questions.ts";
import { type Outcome, toPercentage } from "../domain/scoring.ts";

type BookingRow = { guestRef: string; finishedAt: string; startedAt: string; inviteId: number };

/**
 * A cursor holds the sort values of the last guest of a page. A later attempt or a new link only
 * moves a guest up, so the next page never repeats a guest. A guest who moves up between two reads
 * is on no page. `totals.guests` counts this guest, so the desk sees the difference and reads the
 * list again.
 */
const cursorOf = ({ finishedAt, startedAt, inviteId }: BookingRow) =>
  [finishedAt, startedAt, inviteId].join("_");
export const GUEST_CURSOR = /^[\d:.TZ-]*_[\d:.TZ-]*_\d{1,15}$/;

type InviteRow = {
  id: number;
  guestRef: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
};

type AttemptRow = {
  id: string;
  guestRef: string;
  attemptNumber: number;
  status: AttemptStatus;
  finalScore: number | null;
  pointsMax: number;
  passed: 0 | 1 | null;
  startedAt: string;
  submittedAt: string | null;
  /** A void question does not count, as in the review of the guest. */
  questions: number;
  answered: number;
};

type MissRow = { guestRef: string; questionId: number; outcome: Outcome };

/**
 * One page of the guests who have a link: the last results first, then the open quizzes, then the
 * guests who did not start. Many guests miss the same rule, so a guest refers to a question by its
 * ID, and the page holds the text of each question one time.
 */
export function listGuestResults(
  db: Database,
  buildingId: number,
  { limit, cursor }: { limit: number; cursor?: string | undefined },
) {
  const [finishedAt = "", startedAt = "", inviteId = 0] = cursor?.split("_") ?? [];
  // One row more than the page shows if another page exists.
  const found = queryAll<BookingRow>(
    db,
    `SELECT * FROM (
       SELECT i.guest_ref AS guestRef, max(i.id) AS inviteId,
         coalesce((SELECT max(submitted_at) FROM attempts a
                   WHERE a.building_id = i.building_id AND a.guest_ref = i.guest_ref), '')
           AS finishedAt,
         coalesce((SELECT max(started_at) FROM attempts a
                   WHERE a.building_id = i.building_id AND a.guest_ref = i.guest_ref), '')
           AS startedAt
       FROM invites i WHERE i.building_id = :buildingId GROUP BY i.guest_ref
     )
     WHERE :isFirstPage = 1 OR (finishedAt, startedAt, inviteId) < (:finishedAt, :startedAt, :inviteId)
     ORDER BY finishedAt DESC, startedAt DESC, inviteId DESC LIMIT :limit + 1`,
    {
      buildingId,
      limit,
      isFirstPage: cursor === undefined ? 1 : 0,
      finishedAt,
      startedAt,
      inviteId: Number(inviteId),
    },
  );
  const bookings = found.slice(0, limit);
  const guestRefs = JSON.stringify(bookings.map(({ guestRef }) => guestRef));

  const invites = queryAll<InviteRow>(
    db,
    `SELECT id, guest_ref AS guestRef, created_at AS createdAt, expires_at AS expiresAt,
       revoked_at AS revokedAt
     FROM invites
     WHERE building_id = :buildingId AND guest_ref IN (SELECT value FROM json_each(:guestRefs))
     ORDER BY id DESC`,
    { buildingId, guestRefs },
  );
  const attempts = queryAll<AttemptRow>(
    db,
    `SELECT a.id, a.guest_ref AS guestRef, a.attempt_number AS attemptNumber, a.status,
       a.final_score AS finalScore, a.points_max AS pointsMax, a.passed,
       a.started_at AS startedAt, a.submitted_at AS submittedAt,
       count(*) FILTER (WHERE NOT ${IS_VOID}) AS questions,
       count(ans.position) FILTER (WHERE NOT ${IS_VOID}) AS answered
     FROM attempts a
     JOIN attempt_questions aq ON aq.attempt_id = a.id
     JOIN questions q ON q.id = aq.question_id
     LEFT JOIN answers ans ON ans.attempt_id = aq.attempt_id AND ans.position = aq.position
     WHERE a.building_id = :buildingId AND a.guest_ref IN (SELECT value FROM json_each(:guestRefs))
     GROUP BY a.id ORDER BY a.started_at DESC, a.attempt_number DESC`,
    { buildingId, guestRefs },
  );
  // A retake often does not ask a missed rule again. The last submitted attempt that asked a question
  // thus decides. A question that is retired now is no missed rule: a person found an error in it, or
  // the rule is not in the house rules any more.
  const misses = queryAll<MissRow>(
    db,
    `SELECT f.guest_ref AS guestRef, f.question_id AS questionId, f.outcome
     FROM answer_facts f JOIN questions q ON q.id = f.question_id AND q.retired_at IS NULL
     WHERE f.building_id = :buildingId AND f.guest_ref IN (SELECT value FROM json_each(:guestRefs))
       AND f.outcome <> 'correct' AND NOT EXISTS (
         SELECT 1 FROM attempts a JOIN attempt_questions aq ON aq.attempt_id = a.id
         WHERE a.building_id = f.building_id AND a.guest_ref = f.guest_ref
           AND a.status = 'submitted' AND a.attempt_number > f.attempt_number
           AND aq.question_id = f.question_id)
     ORDER BY f.attempt_number DESC, f.position`,
    { buildingId, guestRefs },
  );
  const invitesByGuest = Map.groupBy(invites, ({ guestRef }) => guestRef);
  const attemptsByGuest = Map.groupBy(attempts, ({ guestRef }) => guestRef);
  const missesByGuest = Map.groupBy(misses, ({ guestRef }) => guestRef);

  const toResult = (attempt: AttemptRow) => ({
    attemptId: attempt.id,
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    submittedAt: attempt.submittedAt,
    questions: attempt.questions,
    answered: attempt.answered,
    percentage:
      attempt.finalScore === null ? null : toPercentage(attempt.finalScore, attempt.pointsMax),
    passed: attempt.passed === null ? null : attempt.passed === 1,
  });

  const guests = bookings.map(({ guestRef }) => {
    const own = attemptsByGuest.get(guestRef) ?? [];
    const submitted = own.find(({ status }) => status === "submitted");
    // An open retake must not hide a result.
    const latest = submitted ?? own[0];
    return {
      guestRef,
      invites: invitesByGuest.get(guestRef)!.map(({ id, createdAt, expiresAt, revokedAt }) => ({
        id,
        createdAt,
        expiresAt,
        revokedAt,
      })),
      /** The rules that this guest missed in any attempt and did not answer right after that. */
      missedRules: (missesByGuest.get(guestRef) ?? []).map(({ questionId, outcome }) => ({
        questionId,
        outcome,
      })),
      /** The latest submitted attempt, or the latest open one. Null before the first attempt. */
      latest: latest ? toResult(latest) : null,
      retakeInProgress:
        submitted !== undefined && own.some(({ status }) => status === "in_progress"),
      earlier: own
        .filter(({ attemptNumber }) => latest && attemptNumber < latest.attemptNumber)
        .map(toResult),
    };
  });

  return {
    guests,
    questions: listQuestionTexts(db, new Set(misses.map(({ questionId }) => questionId))),
    totals: countGuests(db, buildingId),
    nextCursor: found.length > limit ? cursorOf(bookings.at(-1)!) : null,
  };
}

function listQuestionTexts(db: Database, ids: Set<number>) {
  return queryAll<{ id: number; section: string; prompt: string; quotes: string }>(
    db,
    `SELECT q.id, ${CURRENT_SECTION}, q.prompt, q.quotes FROM questions q
     WHERE q.id IN (SELECT value FROM json_each(:ids)) ORDER BY q.id`,
    { ids: JSON.stringify([...ids]) },
  ).map((row) => ({ ...row, quotes: JSON.parse(row.quotes) as string[] }));
}

/**
 * The numbers of the complete list, because a page has only a part of it. The first submitted
 * attempt is the first try. A guest on a retake knows the answers.
 */
function countGuests(db: Database, buildingId: number) {
  return queryOne<{ guests: number; finished: number; passedFirstTry: number }>(
    db,
    `SELECT (SELECT count(DISTINCT guest_ref) FROM invites WHERE building_id = :buildingId) AS guests,
       count(*) AS finished, count(*) FILTER (WHERE passed = 1) AS passedFirstTry
     FROM attempts a
     WHERE a.building_id = :buildingId AND a.status = 'submitted' AND NOT EXISTS (
       SELECT 1 FROM attempts f
       WHERE f.building_id = a.building_id AND f.guest_ref = a.guest_ref
         AND f.status = 'submitted' AND f.attempt_number < a.attempt_number)`,
    { buildingId },
  )!;
}
