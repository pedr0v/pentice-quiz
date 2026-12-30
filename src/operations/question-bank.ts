import type { Building } from "../db/buildings.ts";
import { type Database, queryAll, queryOne } from "../db/database.ts";
import {
  parseQuestionContent,
  QUESTION_CONTENT_COLUMNS,
  type QuestionContentRow,
  retireActiveQuestion,
} from "../db/questions.ts";
import type { Dependencies } from "../dependencies.ts";
import { AppError } from "../errors.ts";
import { repairQuestionBank } from "../generation/carry-over.ts";

type BankRow = QuestionContentRow & {
  id: number;
  risk: number;
  source: "llm" | "seed";
  strategy: string;
  retiredAt: string | null;
  retiredReason: string | null;
};

/**
 * All questions of the current document version, with the answers and the quotes. Then the retired
 * questions of the building that only older versions have. An active question without a link to the
 * current version is not in new quizzes, so the list does not have it.
 */
export function listQuestionBank(
  db: Database,
  { id: buildingId, currentDocumentId }: Pick<Building, "id" | "currentDocumentId">,
) {
  return queryAll<BankRow>(
    db,
    `SELECT q.id, ${QUESTION_CONTENT_COLUMNS}, q.risk, q.source, q.strategy,
       q.retired_at AS retiredAt, q.retired_reason AS retiredReason
     FROM questions q LEFT JOIN document_questions dq
       ON dq.question_id = q.id AND dq.document_id = :currentDocumentId
     WHERE q.building_id = :buildingId
       AND (dq.document_id IS NOT NULL OR q.retired_at IS NOT NULL)
     ORDER BY dq.document_id IS NULL, dq.section_order, q.id`,
    { buildingId, currentDocumentId },
  ).map(parseQuestionContent);
}

/**
 * Takes a question out of new quizzes and out of the statistics.
 * It becomes void in the open attempts. Past scores do not change.
 */
export function retireQuestion(deps: Dependencies, id: number, reason: string): void {
  const { db, now } = deps;
  const question = queryOne<{ buildingId: number }>(
    db,
    "SELECT building_id AS buildingId FROM questions WHERE id = :id",
    { id },
  );
  if (!question) throw new AppError(404, "unknown_question", "This question does not exist.");
  if (!retireActiveQuestion(db, now(), id, reason)) {
    throw new AppError(409, "already_retired", "This question is already retired.");
  }
  repairQuestionBank(deps, question.buildingId);
}

type RunRow = {
  id: number;
  documentId: number;
  strategy: string;
  status: "running" | "completed" | "failed";
  generatorModel: string | null;
  verifierModel: string | null;
  candidates: number;
  accepted: number;
  rejected: number;
  usedSeed: 0 | 1;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

type RejectionRow = { runId: number; gate: string; reason: string; candidate: string };
type GateRow = { gate: string; count: number; reason: string; candidate: string };

/** One page of the generation runs of a building, newest first, with each rejected candidate. */
export function listGenerationRuns(
  db: Database,
  buildingId: number,
  { limit, cursor }: { limit: number; cursor?: number | undefined },
) {
  // One row more than the page shows if another page exists. The cursor is the ID of the last run.
  const found = queryAll<RunRow>(
    db,
    `SELECT r.id, r.document_id AS documentId, r.strategy, r.status,
       r.generator_model AS generatorModel, r.verifier_model AS verifierModel,
       r.candidates, r.accepted, r.rejected, r.used_seed AS usedSeed, r.error,
       r.started_at AS startedAt, r.finished_at AS finishedAt
     FROM generation_runs r JOIN documents d ON d.id = r.document_id
     WHERE d.building_id = :buildingId AND (:cursor IS NULL OR r.id < :cursor)
     ORDER BY r.id DESC LIMIT :limit + 1`,
    { buildingId, limit, cursor: cursor ?? null },
  );
  const runs = found.slice(0, limit);
  const rejections = queryAll<RejectionRow>(
    db,
    `SELECT run_id AS runId, gate, reason, candidate FROM generation_rejections
     WHERE run_id IN (SELECT value FROM json_each(:runIds)) ORDER BY id`,
    { runIds: JSON.stringify(runs.map(({ id }) => id)) },
  );
  const rejectionsByRun = Map.groupBy(rejections, ({ runId }) => runId);
  return {
    runs: runs.map((run) => ({
      ...run,
      usedSeed: run.usedSeed === 1,
      rejections: (rejectionsByRun.get(run.id) ?? []).map(({ gate, reason, candidate }) => ({
        gate,
        reason,
        candidate: JSON.parse(candidate) as unknown,
      })),
    })),
    totals: countCandidates(db, buildingId),
    nextCursor: found.length > limit ? runs.at(-1)!.id : null,
  };
}

/** The numbers of all runs, because a page has only a part of them. */
function countCandidates(db: Database, buildingId: number) {
  const { accepted } = queryOne<{ accepted: number }>(
    db,
    `SELECT coalesce(sum(r.accepted), 0) AS accepted
     FROM generation_runs r JOIN documents d ON d.id = r.document_id
     WHERE d.building_id = :buildingId`,
    { buildingId },
  )!;
  // With max(), SQLite takes the other columns from the same row: the last rejection of the gate.
  const gates = queryAll<GateRow & { lastId: number }>(
    db,
    `SELECT j.gate, count(*) AS count, max(j.id) AS lastId, j.reason, j.candidate
     FROM generation_rejections j
     JOIN generation_runs r ON r.id = j.run_id
     JOIN documents d ON d.id = r.document_id
     WHERE d.building_id = :buildingId GROUP BY j.gate ORDER BY count DESC, lastId DESC`,
    { buildingId },
  );
  return {
    accepted,
    /** For each gate, the number of rejected questions and the last one as an example. */
    rejected: gates.map(({ gate, count, reason, candidate }) => ({
      gate,
      count,
      example: { reason, candidate: JSON.parse(candidate) as unknown },
    })),
  };
}
