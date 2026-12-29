import { MIN_QUIZ_LENGTH } from "../attempts/attempts.ts";
import { type Building, getBuilding, getDocument, type StoredDocument } from "../db/buildings.ts";
import { type Database, execute, inTransaction, queryOne } from "../db/database.ts";
import {
  addQuestion,
  countQuestionsPerSection,
  listActiveQuestions,
  listQuestionKeys,
  type QuestionOrigin,
} from "../db/questions.ts";
import { createDuplicateGate } from "../domain/gates.ts";
import { type HouseRules, parseHouseRules } from "../domain/house-rules.ts";
import type { Dependencies } from "../dependencies.ts";
import { describeError, enqueue, PermanentJobError } from "../jobs/queue.ts";
import type { LlmCall } from "../llm/ask.ts";
import {
  type AcceptedQuestion,
  type BatchResult,
  generateBatch,
  type Rejection,
} from "./generate.ts";
import { loadSeedQuestions } from "./seed-bank.ts";
import { type GenerationBatch, generateBySection } from "./strategies.ts";

type Origin = Omit<QuestionOrigin, "source" | "now">;

/** What a run did until now. The run row gets these values when the run ends. */
type Totals = {
  accepted: number;
  rejected: number;
  seeded: number;
  errors: string[];
  calls: LlmCall[];
};

/** Queues the generation if the current document has no complete bank. */
export function ensureQuestionBank({ db, llm, now }: Dependencies, building: Building): void {
  const documentId = building.currentDocumentId;
  const { runs, completed } = queryOne<{ runs: number; completed: number }>(
    db,
    `SELECT count(*) AS runs, count(*) FILTER (WHERE status = 'completed') AS completed
     FROM generation_runs WHERE document_id = :documentId`,
    { documentId },
  )!;
  const isReady = listActiveQuestions(db, documentId).length >= MIN_QUIZ_LENGTH;
  if (completed > 0 && isReady) return;
  // Without an API key, a second run gives the same result as the first one.
  if (llm === null && runs > 0) return;
  enqueueGeneration(db, now(), documentId);
}

function enqueueGeneration(db: Database, now: Date, documentId: number): void {
  const dedupeKey = `document:${documentId}`;
  enqueue(db, now, { kind: "generate_questions", payload: { documentId }, dedupeKey });
}

/**
 * The generation job. It adds the questions that the document still lacks, and stores each
 * batch immediately. A run after a stop or an error continues with the missing sections.
 * It throws if the LLM failed, so the queue tries again later.
 */
export async function runGeneration(deps: Dependencies, documentId: number): Promise<void> {
  const { db, llm, now, log } = deps;
  const document = getDocument(db, documentId);
  // A newer version has its own job.
  if (!isCurrent(db, document)) return;

  const rules = parseHouseRules(document.markdown)!;
  const strategy = generateBySection;
  const plan = strategy.plan(rules, countQuestionsPerSection(db, documentId));
  const runId = startRun(db, now(), documentId, strategy.name);
  const origin = { buildingId: document.buildingId, documentId, runId, strategy: strategy.name };
  const totals: Totals = { accepted: 0, rejected: 0, seeded: 0, errors: [], calls: [] };

  if (llm === null) {
    if (plan.length > 0) totals.errors.push("OPENROUTER_API_KEY is not set");
  } else {
    try {
      await runBatches(deps, { llm, document, rules, plan, origin, totals });
    } catch (error) {
      totals.errors.push(`Unexpected error: ${describeError(error)}`);
    }
  }
  inTransaction(db, () => {
    addSeedQuestions(db, now(), { document, rules, origin, totals });
    finishRun(db, now(), runId, totals);
  });

  const { errors, calls, ...counts } = totals;
  const error = errors.join("\n");
  log({
    event: "generation_finished",
    runId,
    documentId,
    ...counts,
    llmCalls: calls.length,
    error,
  });
  if (error === "") return;
  throw llm === null ? new PermanentJobError(error) : new Error(error);
}

async function runBatches(
  { db, now }: Dependencies,
  input: {
    llm: NonNullable<Dependencies["llm"]>;
    document: StoredDocument;
    rules: HouseRules;
    plan: GenerationBatch[];
    origin: Origin;
    totals: Totals;
  },
): Promise<void> {
  const { llm, document, rules, plan, origin, totals } = input;
  const duplicates = createDuplicateGate(listQuestionKeys(db, document.buildingId));
  // One call after the other, because free models have low rate limits.
  for (const batch of plan) {
    const result = await generateBatch(llm, rules, batch, duplicates);
    const isStored = inTransaction(db, () => {
      // The document can change during the LLM calls. Its old version needs no new question.
      if (!isCurrent(db, document)) return false;
      storeBatch(db, now(), { result, origin, totals });
      return true;
    });
    if (!isStored) {
      totals.errors.push("The document changed during the run");
      return;
    }
  }
}

function isCurrent(db: Database, { id, buildingId }: StoredDocument): boolean {
  return getBuilding(db, buildingId).currentDocumentId === id;
}

function startRun(db: Database, now: Date, documentId: number, strategy: string): number {
  // A process that stopped leaves its run open. Only this job writes runs of this document.
  execute(
    db,
    `UPDATE generation_runs AS r SET status = 'failed', finished_at = :now,
       error = 'The process stopped during the run',
       accepted = (SELECT count(*) FROM questions q WHERE q.generation_run_id = r.id),
       rejected = (SELECT count(*) FROM generation_rejections j WHERE j.run_id = r.id)
     WHERE document_id = :documentId AND status = 'running'`,
    { documentId, now: now.toISOString() },
  );
  const { lastInsertRowid } = execute(
    db,
    `INSERT INTO generation_runs (document_id, strategy, status, started_at)
     VALUES (:documentId, :strategy, 'running', :now)`,
    { documentId, strategy, now: now.toISOString() },
  );
  return Number(lastInsertRowid);
}

function storeBatch(
  db: Database,
  now: Date,
  { result, origin, totals }: { result: BatchResult; origin: Origin; totals: Totals },
): void {
  const rejections = [...result.rejections];
  for (const item of result.accepted) {
    if (addQuestion(db, item, { ...origin, source: "llm", now })) totals.accepted++;
    else rejections.push(lateDuplicate(item));
  }
  for (const { gate, reason, candidate } of rejections) {
    execute(
      db,
      `INSERT INTO generation_rejections (run_id, gate, reason, candidate, created_at)
       VALUES (:runId, :gate, :reason, :candidate, :now)`,
      {
        runId: origin.runId,
        gate,
        reason,
        candidate: JSON.stringify(candidate),
        now: now.toISOString(),
      },
    );
  }
  totals.rejected += rejections.length;
  totals.errors.push(...result.errors);
  totals.calls.push(...result.calls);
}

/** Another job can add the same question while this job waits for the LLM. */
function lateDuplicate({ question }: AcceptedQuestion): Rejection {
  return { gate: "duplicate", reason: "Another run added this question", candidate: question };
}

/** The reviewed questions are the fallback if the bank is too small for a quiz. */
function addSeedQuestions(
  db: Database,
  now: Date,
  input: { document: StoredDocument; rules: HouseRules; origin: Origin; totals: Totals },
): void {
  const { document, rules, origin, totals } = input;
  const bankSize = listActiveQuestions(db, document.id).length;
  if (bankSize >= MIN_QUIZ_LENGTH || !isCurrent(db, document)) return;
  if (totals.errors.length === 0) {
    totals.errors.push(`The bank has only ${bankSize} questions after the run`);
  }
  const bank = listQuestionKeys(db, document.buildingId);
  for (const item of loadSeedQuestions(document.contentHash, rules, bank)) {
    if (addQuestion(db, item, { ...origin, source: "seed", now })) totals.seeded++;
  }
}

function finishRun(db: Database, now: Date, runId: number, totals: Totals): void {
  const { accepted, rejected, seeded, errors, calls } = totals;
  const modelsFor = (purpose: LlmCall["purpose"]) => {
    const answered = calls.filter((call) => call.purpose === purpose && call.outcome === "ok");
    return [...new Set(answered.map(({ model }) => model))].join(", ") || null;
  };
  execute(
    db,
    `UPDATE generation_runs SET status = :status, generator_model = :generatorModel,
       verifier_model = :verifierModel, candidates = :candidates, accepted = :accepted,
       rejected = :rejected, used_seed = :usedSeed, error = :error, finished_at = :now
     WHERE id = :runId`,
    {
      runId,
      status: errors.length > 0 ? "failed" : "completed",
      generatorModel: modelsFor("generate"),
      verifierModel: modelsFor("verify"),
      candidates: accepted + rejected,
      accepted,
      rejected,
      usedSeed: seeded > 0 ? 1 : 0,
      error: errors.join("\n") || null,
      now: now.toISOString(),
    },
  );
}
