import { MIN_QUIZ_LENGTH } from "../attempts/attempts.ts";
import { type Building, getDocument, type StoredDocument } from "../db/buildings.ts";
import { type Database, execute, inTransaction, queryOne } from "../db/database.ts";
import {
  addQuestion,
  listActiveQuestions,
  listQuestionKeys,
  type QuestionOrigin,
} from "../db/questions.ts";
import { type HouseRules, parseHouseRules } from "../domain/house-rules.ts";
import type { Dependencies } from "../dependencies.ts";
import { type AcceptedQuestion, generateQuestions, type GenerationResult } from "./generate.ts";
import { loadSeedQuestions } from "./seed-bank.ts";
import { generateBySection } from "./strategies.ts";

/**
 * Starts the generation for a document and returns immediately.
 * The generation runs in this process, so a restart stops it.
 */
export function startGeneration(deps: Dependencies, documentId: number): void {
  runGeneration(deps, documentId).catch((error: unknown) => {
    deps.log({ event: "generation_crashed", documentId, error: String(error) });
  });
}

/** Starts the generation if the current document has no complete bank and no active run. */
export function ensureQuestionBank(deps: Dependencies, building: Building): void {
  const documentId = building.currentDocumentId;
  const { running, completed } = queryOne<{ running: number; completed: number }>(
    deps.db,
    `SELECT count(*) FILTER (WHERE status = 'running') AS running,
       count(*) FILTER (WHERE status = 'completed') AS completed
     FROM generation_runs WHERE document_id = :documentId`,
    { documentId },
  )!;
  const isReady = listActiveQuestions(deps.db, documentId).length >= MIN_QUIZ_LENGTH;
  if (running > 0 || (completed > 0 && isReady)) return;
  startGeneration(deps, documentId);
}

/** Closes the runs that a stopped process left open. The app calls it one time at boot. */
export function closeInterruptedRuns(db: Database, now: Date): void {
  execute(
    db,
    `UPDATE generation_runs SET status = 'failed', finished_at = :now,
       error = 'The process stopped during the run' WHERE status = 'running'`,
    { now: now.toISOString() },
  );
}

/** Generates questions for one document version and stores the result. */
export async function runGeneration(deps: Dependencies, documentId: number): Promise<void> {
  const { db, llm, now } = deps;
  const strategy = generateBySection;
  const document = getDocument(db, documentId);
  const rules = parseHouseRules(document.markdown)!;
  const { lastInsertRowid } = execute(
    db,
    `INSERT INTO generation_runs (document_id, strategy, status, started_at)
     VALUES (:documentId, :strategy, 'running', :now)`,
    { documentId, strategy: strategy.name, now: now().toISOString() },
  );
  const runId = Number(lastInsertRowid);

  let result: GenerationResult = { accepted: [], rejections: [], errors: [], calls: [] };
  if (llm === null) {
    result.errors.push("OPENROUTER_API_KEY is not set");
  } else {
    try {
      const bank = listQuestionKeys(db, document.buildingId);
      result = await generateQuestions(llm, rules, strategy, bank);
    } catch (error) {
      result.errors.push(`Unexpected error: ${String(error)}`);
    }
  }
  const origin = { buildingId: document.buildingId, documentId, runId, now: now() };
  const summary = inTransaction(db, () =>
    storeResult(db, { document, rules, result, origin: { ...origin, strategy: strategy.name } }),
  );
  deps.log({ event: "generation_finished", runId, documentId, ...summary });
}

function storeResult(
  db: Database,
  input: {
    document: StoredDocument;
    rules: HouseRules;
    result: GenerationResult;
    origin: Omit<QuestionOrigin, "source">;
  },
) {
  const { document, rules, result, origin } = input;
  const errors = [...result.errors];
  const rejections = [...result.rejections];
  let accepted = 0;

  for (const item of result.accepted) {
    if (addQuestion(db, item, { ...origin, source: "llm" })) accepted++;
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
        now: origin.now.toISOString(),
      },
    );
  }

  let seeded = 0;
  const bankSize = listActiveQuestions(db, document.id).length;
  if (bankSize < MIN_QUIZ_LENGTH) {
    if (errors.length === 0) errors.push(`The bank has only ${bankSize} questions after the run`);
    const bank = listQuestionKeys(db, document.buildingId);
    for (const item of loadSeedQuestions(document.contentHash, rules, bank)) {
      if (addQuestion(db, item, { ...origin, source: "seed" })) seeded++;
    }
  }

  const modelsFor = (purpose: "generate" | "verify") =>
    [
      ...new Set(
        result.calls
          .filter((call) => call.purpose === purpose && call.outcome === "ok")
          .map(({ model }) => model),
      ),
    ].join(", ") || null;
  const status = errors.length > 0 ? "failed" : "completed";
  const error = errors.join("\n") || null;
  execute(
    db,
    `UPDATE generation_runs SET status = :status, generator_model = :generatorModel,
       verifier_model = :verifierModel, candidates = :candidates, accepted = :accepted,
       rejected = :rejected, used_seed = :usedSeed, error = :error, finished_at = :now
     WHERE id = :runId`,
    {
      runId: origin.runId,
      status,
      generatorModel: modelsFor("generate"),
      verifierModel: modelsFor("verify"),
      candidates: accepted + rejections.length,
      accepted,
      rejected: rejections.length,
      usedSeed: seeded > 0 ? 1 : 0,
      error,
      now: origin.now.toISOString(),
    },
  );
  return {
    status,
    accepted,
    rejected: rejections.length,
    seeded,
    llmCalls: result.calls.length,
    error,
  };
}

/** Another run can add the same question while this run waits for the LLM. */
function lateDuplicate({ question }: AcceptedQuestion): GenerationResult["rejections"][number] {
  return { gate: "duplicate", reason: "Another run added this question", candidate: question };
}
