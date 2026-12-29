import { type Database, queryAll } from "../db/database.ts";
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
};

type MissRow = {
  attemptId: string;
  section: string;
  prompt: string;
  quotes: string;
  outcome: Outcome;
};

/** One row per guest: the latest attempt, the earlier attempts and the rules that they missed. */
export function listGuestResults(db: Database, buildingId: number) {
  const attempts = queryAll<AttemptRow>(
    db,
    `SELECT id, guest_ref AS guestRef, attempt_number AS attemptNumber, status,
       final_score AS finalScore, points_max AS pointsMax, passed,
       started_at AS startedAt, submitted_at AS submittedAt
     FROM attempts WHERE building_id = :buildingId ORDER BY started_at DESC, attempt_number DESC`,
    { buildingId },
  );
  const misses = queryAll<MissRow>(
    db,
    `SELECT f.attempt_id AS attemptId, q.section, q.prompt, q.quotes, f.outcome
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
    const [latest, ...earlier] = own.map(toResult);
    return { guestRef, latest: latest!, earlier };
  });
}
