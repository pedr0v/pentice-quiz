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

/** All questions of the current document version, with the answers and the quotes. */
export function listQuestionBank(db: Database, documentId: number) {
  return queryAll<BankRow>(
    db,
    `SELECT q.id, ${QUESTION_CONTENT_COLUMNS}, q.risk, q.source, q.strategy,
       q.retired_at AS retiredAt, q.retired_reason AS retiredReason
     FROM document_questions dq JOIN questions q ON q.id = dq.question_id
     WHERE dq.document_id = :documentId ORDER BY dq.section_order, q.id`,
    { documentId },
  ).map(parseQuestionContent);
}

/**
 * Takes a question out of new quizzes and out of the statistics.
 * Attempts that contain the question keep it, and past scores do not change.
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

/** The generation runs of a building, newest first, with each rejected candidate. */
export function listGenerationRuns(db: Database, buildingId: number) {
  const runs = queryAll<RunRow>(
    db,
    `SELECT r.id, r.document_id AS documentId, r.strategy, r.status,
       r.generator_model AS generatorModel, r.verifier_model AS verifierModel,
       r.candidates, r.accepted, r.rejected, r.used_seed AS usedSeed, r.error,
       r.started_at AS startedAt, r.finished_at AS finishedAt
     FROM generation_runs r JOIN documents d ON d.id = r.document_id
     WHERE d.building_id = :buildingId ORDER BY r.id DESC`,
    { buildingId },
  );
  const rejections = queryAll<RejectionRow>(
    db,
    `SELECT j.run_id AS runId, j.gate, j.reason, j.candidate
     FROM generation_rejections j
     JOIN generation_runs r ON r.id = j.run_id
     JOIN documents d ON d.id = r.document_id
     WHERE d.building_id = :buildingId ORDER BY j.id`,
    { buildingId },
  );
  const rejectionsByRun = Map.groupBy(rejections, ({ runId }) => runId);
  return runs.map((run) => ({
    ...run,
    usedSeed: run.usedSeed === 1,
    rejections: (rejectionsByRun.get(run.id) ?? []).map(({ gate, reason, candidate }) => ({
      gate,
      reason,
      candidate: JSON.parse(candidate) as unknown,
    })),
  }));
}
