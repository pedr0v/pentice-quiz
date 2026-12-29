import { type Database, queryAll } from "../db/database.ts";
import { CURRENT_SECTION } from "../db/questions.ts";
import { type Outcome, toPercentage } from "../domain/scoring.ts";

type AttemptRow = {
  id: string;
  guestRef: string;
  attemptNumber: number;
  status: "in_progress" | "submitted" | "expired";
  finalScore: number | null;
  pointsMax: number;
  passed: 0 | 1 | null;
  startedAt: string;
  submittedAt: string | null;
  questions: number;
  answered: number;
};

type MissRow = {
  attemptId: string;
  section: string;
  prompt: string;
  quotes: string;
  outcome: Outcome;
};

/**
 * One row per guest: the result, the attempts before it and the rules that they missed.
 * `latest` is the latest submitted attempt. An open retake must not hide a result.
 */
export function listGuestResults(db: Database, buildingId: number) {
  const attempts = queryAll<AttemptRow>(
    db,
    `SELECT id, guest_ref AS guestRef, attempt_number AS attemptNumber, status,
       final_score AS finalScore, points_max AS pointsMax, passed,
       started_at AS startedAt, submitted_at AS submittedAt, question_count AS questions,
       (SELECT count(*) FROM answers WHERE attempt_id = attempts.id) AS answered
     FROM attempts WHERE building_id = :buildingId ORDER BY started_at DESC, attempt_number DESC`,
    { buildingId },
  );
  const misses = queryAll<MissRow>(
    db,
    `SELECT f.attempt_id AS attemptId, ${CURRENT_SECTION}, q.prompt, q.quotes, f.outcome
     FROM answer_facts f JOIN questions q ON q.id = f.question_id
     WHERE f.building_id = :buildingId AND f.outcome <> 'correct'
     ORDER BY f.position`,
    { buildingId },
  );
  const missesByAttempt = Map.groupBy(misses, ({ attemptId }) => attemptId);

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
    missedRules: (missesByAttempt.get(attempt.id) ?? []).map((miss) => ({
      section: miss.section,
      prompt: miss.prompt,
      quotes: JSON.parse(miss.quotes) as string[],
      outcome: miss.outcome,
    })),
  });

  return [...Map.groupBy(attempts, ({ guestRef }) => guestRef)].map(([guestRef, own]) => {
    const submitted = own.find(({ status }) => status === "submitted");
    const latest = submitted ?? own[0]!;
    return {
      guestRef,
      latest: toResult(latest),
      retakeInProgress:
        submitted !== undefined && own.some(({ status }) => status === "in_progress"),
      earlier: own
        .filter(({ attemptNumber }) => attemptNumber < latest.attemptNumber)
        .map(toResult),
    };
  });
}
