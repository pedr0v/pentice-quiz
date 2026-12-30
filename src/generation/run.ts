import { startActiveObservation } from "@langfuse/tracing";
import {
  getBuilding,
  getDocument,
  isCurrentDocument,
  type StoredDocument,
} from "../db/buildings.ts";
import { type Database, execute, inTransaction, queryAll, queryOne } from "../db/database.ts";
import {
  addQuestion,
  listActiveQuestions,
  listBankQuestions,
  listQuestionKeys,
  type QuestionOrigin,
} from "../db/questions.ts";
import { createDuplicateGate } from "../domain/gates.ts";
import { type HouseRules, parseHouseRules } from "../domain/house-rules.ts";
import { MIN_QUIZ_LENGTH } from "../domain/selection.ts";
import type { Dependencies } from "../dependencies.ts";
import {
  describeError,
  enqueue,
  hasFailedCalls,
  hasFailedJob,
  hasJobSince,
  type JobPayloads,
  NO_API_KEY,
  PermanentJobError,
} from "../jobs/queue.ts";
import type { LlmCall } from "../llm/ask.ts";
import {
  type AcceptedQuestion,
  type BatchResult,
  generateBatch,
  type Rejection,
} from "./generate.ts";
import { loadSeedQuestions } from "./seed-bank.ts";
import {
  type BankQuestion,
  GENERATION_STRATEGIES,
  type GenerationBatch,
  type SectionTries,
  STRATEGY_NAMES,
} from "./strategies.ts";
import { type GateResult, scoreCandidates, scoreRun } from "../observability/langfuse.ts";
import type { Verdict } from "./verify.ts";
import { listMissRates } from "../operations/missed-questions.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

type Origin = Omit<QuestionOrigin, "source" | "now">;

/** What a run did until now, for the log and the trace. */
type Totals = {
  accepted: number;
  rejected: number;
  seeded: number;
  errors: string[];
  calls: LlmCall[];
  verdicts: Verdict["status"][];
};

type GenerationJob = JobPayloads["generate_questions"];

const jobFor = (payload: GenerationJob) => ({
  kind: "generate_questions" as const,
  payload,
  dedupeKey: ["document", payload.documentId, payload.strategy, payload.questionsPerSection]
    .filter((part) => part !== undefined)
    .join(":"),
});

/**
 * Queues the generation if a section of the document lacks questions. A question can retire
 * after a completed run, so an old run proves nothing about the current bank. A refresh by
 * operations skips the wait after a failed job.
 */
export function ensureQuestionBank(
  deps: Dependencies,
  documentId: number,
  { skipsCooldown = false } = {},
): void {
  const { db, llm, now } = deps;
  const rules = parseHouseRules(getDocument(db, documentId).markdown)!;
  const bank = listBankQuestions(db, documentId);
  if (GENERATION_STRATEGIES.by_section({ rules, bank, missed: [] }).length === 0) return;
  if (hasTriedCurrentBank(db, documentId, new Date(now().getTime() - DAY_MS))) return;
  const job = jobFor({ documentId, strategy: "by_section" });
  const waitStart = cooldownStart(deps, documentId, bank.length);
  if (!skipsCooldown && hasFailedCalls(db, job, waitStart)) return;
  if (bank.length >= MIN_QUIZ_LENGTH) {
    // Without an API key, a second job can only load the seed bank again.
    if (llm === null && hasFailedJob(db, job)) return;
  } else if (llm === null && hasFailedWithoutKey(db, documentId, job.dedupeKey)) {
    return;
  }
  enqueue(db, now(), job);
}

/**
 * A job that failed after this time is not queued again. The wait is shorter if the guests have
 * no quiz. It is not zero, because each request of a guest would then start 5 new tries.
 */
export function cooldownStart(
  { db, config, now }: Dependencies,
  documentId: number,
  bankSize: number,
): Date {
  if (bankSize >= MIN_QUIZ_LENGTH) {
    return new Date(now().getTime() - config.generationCooldownHours * HOUR_MS);
  }
  const waitStart = new Date(now().getTime() - config.emptyBankCooldownMinutes * MINUTE_MS);
  // The guests have no quiz, and a job after a retirement can load the seed questions. The failed
  // job did not load them if the bank had 5 questions at that time.
  const { retiredAt } = queryOne<{ retiredAt: string | null }>(
    db,
    `SELECT max(q.retired_at) AS retiredAt FROM questions q
     JOIN documents d ON d.building_id = q.building_id WHERE d.id = :documentId`,
    { documentId },
  )!;
  const lastRetirement = new Date(retiredAt ?? 0);
  return lastRetirement > waitStart ? lastRetirement : waitStart;
}

/** A run before the last retirement of a question says nothing about the current bank. */
const IS_AFTER_RETIREMENTS = `NOT EXISTS (
  SELECT 1 FROM questions q JOIN documents d ON d.building_id = q.building_id
  WHERE d.id = r.document_id AND q.retired_at > r.started_at)`;

/**
 * True if a run completed after the last retirement and after the given time. Some sections
 * cannot give more questions, and each refresh of the document would call the models again.
 */
function hasTriedCurrentBank(db: Database, documentId: number, since: Date): boolean {
  const run = queryOne(
    db,
    `SELECT 1 FROM generation_runs r
     WHERE r.document_id = :documentId AND r.strategy = 'by_section' AND r.status = 'completed'
       AND r.started_at > :since AND ${IS_AFTER_RETIREMENTS}`,
    { documentId, since: since.toISOString() },
  );
  return run !== undefined;
}

/**
 * The tries of each section since the last completed run with the same target. One job can need many
 * runs, and a restart can stop each of them, so the stored rows hold the progress. An old try does
 * not count, because the models can give another answer after one day.
 */
function listTries(
  db: Database,
  documentId: number,
  questionsPerSection: number | undefined,
  since: Date,
): Map<string, SectionTries> {
  const rows = queryAll<SectionTries & { section: string }>(
    db,
    `SELECT t.section, sum(t.complete) AS complete, sum(1 - t.complete) AS stopped
     FROM generation_tries t JOIN generation_runs r ON r.id = t.run_id
     WHERE r.document_id = :documentId AND r.questions_per_section IS :target
       AND r.started_at > :since AND ${IS_AFTER_RETIREMENTS}
       AND NOT EXISTS (SELECT 1 FROM generation_runs c
                       WHERE c.document_id = r.document_id AND c.strategy = r.strategy
                         AND c.questions_per_section IS r.questions_per_section
                         AND c.status = 'completed' AND c.id > r.id)
     GROUP BY t.section`,
    { documentId, target: questionsPerSection ?? null, since: since.toISOString() },
  );
  return new Map(rows.map(({ section, ...tries }) => [section, tries]));
}

/**
 * True if the last job had no API key and loaded the seed bank, and no question retired later.
 * Each request of a guest would then queue a job that changes nothing.
 */
function hasFailedWithoutKey(db: Database, documentId: number, dedupeKey: string): boolean {
  const job = queryOne(
    db,
    `SELECT 1 FROM jobs j JOIN documents d ON d.id = :documentId
     WHERE j.kind = 'generate_questions' AND j.dedupe_key = :dedupeKey AND j.status = 'failed'
       AND j.last_error = :noApiKey
       AND NOT EXISTS (SELECT 1 FROM questions q
                       WHERE q.building_id = d.building_id AND q.retired_at > j.finished_at)`,
    { documentId, dedupeKey, noApiKey: NO_API_KEY },
  );
  return job !== undefined;
}

/** Queues more questions on request. Returns false if the same job is already pending. */
export function requestGeneration({ db, now }: Dependencies, payload: GenerationJob): boolean {
  return enqueue(db, now(), jobFor(payload));
}

/**
 * Queues new questions for a guest who knows most of the bank. The target is an absolute number
 * per section, so a second run of the job adds nothing. A guest can send this request many
 * times, so the same target runs a maximum of one time per day.
 */
export function requestMoreQuestions(
  db: Database,
  now: Date,
  documentId: number,
  quizLength: number,
): void {
  const { sections } = parseHouseRules(getDocument(db, documentId).markdown)!;
  const bankSize = listActiveQuestions(db, documentId).length;
  const questionsPerSection = Math.ceil((bankSize + quizLength) / sections.length);
  const job = jobFor({ documentId, strategy: "by_section", questionsPerSection });
  if (!hasJobSince(db, job, new Date(now.getTime() - DAY_MS))) enqueue(db, now, job);
}

/**
 * The generation job. It adds the questions that the document still lacks, and stores each
 * batch immediately. A run after a stop or an error continues with the missing work.
 * It throws if the LLM failed, so the queue tries again later.
 */
export async function runGeneration(
  deps: Dependencies,
  { documentId, strategy, questionsPerSection }: GenerationJob,
): Promise<void> {
  const { db, llm, now, log } = deps;
  // The payload comes from the database. Another version of the app can know other strategies.
  if (!STRATEGY_NAMES.includes(strategy)) {
    throw new PermanentJobError(`Unknown strategy: ${strategy}`);
  }
  const document = getDocument(db, documentId);
  closeOpenRuns(db, now(), documentId);
  // A newer version has its own job.
  if (!isCurrentDocument(db, document)) return;

  const rules = parseHouseRules(document.markdown)!;
  const bank = listBankQuestions(db, documentId);
  const missed = listMissed(deps, document.buildingId, bank);
  const tries = listTries(db, documentId, questionsPerSection, new Date(now().getTime() - DAY_MS));
  const plan = GENERATION_STRATEGIES[strategy]({ rules, bank, missed, questionsPerSection, tries });
  if (plan.length === 0 && strategy !== "by_section") {
    log({ event: "generation_not_needed", documentId, strategy });
    return;
  }
  const runId = startRun(db, now(), { documentId, strategy, questionsPerSection });
  const origin = { buildingId: document.buildingId, documentId, runId, strategy };
  const totals: Totals = {
    accepted: 0,
    rejected: 0,
    seeded: 0,
    errors: [],
    calls: [],
    verdicts: [],
  };
  const input = { document, rules, origin, totals };

  if (llm === null && plan.length > 0) totals.errors.push(NO_API_KEY);
  await startActiveObservation("generate_questions", async (trace) => {
    try {
      if (llm !== null) await runBatches(deps, { ...input, llm, plan });
    } catch (error) {
      totals.errors.push(`Unexpected error: ${describeError(error)}`);
    }
    try {
      totals.seeded += inTransaction(db, () => addSeedQuestions(deps, input));
    } catch (error) {
      totals.errors.push(`The seed bank did not load: ${describeError(error)}`);
    }
    finishRun(db, now(), runId, totals);

    const { accepted, rejected, seeded, errors } = totals;
    trace.update({
      metadata: {
        building: getBuilding(db, document.buildingId).slug,
        documentHash: document.contentHash,
        strategy,
        runId,
      },
      output: { accepted, rejected, seeded },
      ...(errors.length > 0 ? { level: "ERROR", statusMessage: errors.join("\n") } : {}),
    });
    scoreRun(deps.langfuse, trace, totals);
  });

  const { errors, calls, verdicts: _, ...counts } = totals;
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
  // Only a restart with a key can repair a missing key.
  throw error === NO_API_KEY ? new PermanentJobError(error) : new Error(error);
}

/**
 * A run that stops at the limit counts as failed. The queue then waits and tries again, so the
 * jobs of other buildings can run, and the 5 tries of a job also limit the calls of a document. The
 * next run continues with the sections that had no try.
 */
export const callLimitMessage = ({ maxLlmCallsPerRun }: Dependencies["config"]) =>
  `The run reached its limit of ${maxLlmCallsPerRun} LLM calls. The next run continues.`;

/** The missed questions of the current version, the most missed first. */
function listMissed(
  { db, config }: Dependencies,
  buildingId: number,
  bank: BankQuestion[],
): BankQuestion[] {
  const byId = new Map(bank.map((question) => [question.id, question]));
  const options = { firstAttemptsOnly: true, minAnswers: config.quiz.missedMinAnswers };
  return listMissRates(db, buildingId, options)
    .questions.filter(({ missRate }) => missRate > 0)
    .flatMap(({ questionId }) => byId.get(questionId) ?? []);
}

async function runBatches(
  deps: Dependencies,
  input: {
    llm: NonNullable<Dependencies["llm"]>;
    document: StoredDocument;
    rules: HouseRules;
    plan: GenerationBatch[];
    origin: Origin;
    totals: Totals;
  },
): Promise<void> {
  const { db, now, random, langfuse, config } = deps;
  const { llm, document, rules, plan, origin, totals } = input;
  let duplicates = createDuplicateGate(listQuestionKeys(db, document.buildingId));
  // One call after the other, because free models have low rate limits.
  for (const batch of plan) {
    // A batch that had all calls of a run cannot get more, so it gets no second try for the rest.
    const hadAllCalls = totals.calls.length === 0;
    const { isStored, isRateLimited, isStopped, hasLlmFailure } = await startActiveObservation(
      "batch",
      async (span) => {
        const result = await generateBatch(llm, {
          sections: rules.sections,
          batch,
          duplicates,
          random,
          maxCalls: config.maxLlmCallsPerRun - totals.calls.length,
        });
        const hasRest = result.skipped.length > 0 && !hadAllCalls;
        const gateResults = inTransaction(db, () => {
          // The document can change during the LLM calls. Its old version needs no new question.
          if (!isCurrentDocument(db, document)) return null;
          const isComplete = result.errors.length === 0 && !hasRest;
          if (origin.strategy === "by_section") storeTries(db, origin.runId, batch, isComplete);
          return storeBatch(db, now(), { result, origin, totals });
        });
        span.update({ input: batch, output: gateResults });
        scoreCandidates(langfuse, span, gateResults ?? []);
        return {
          isStored: gateResults !== null,
          isRateLimited: result.isRateLimited,
          isStopped: hasRest,
          hasLlmFailure: result.errors.length > 0,
        };
      },
    );
    if (!isStored) {
      totals.errors.push("The document changed during the run");
      return;
    }
    // The job fails with the stored error, and the queue waits longer than this worker can.
    if (isRateLimited) return;
    const hasMoreWork = isStopped || batch !== plan.at(-1);
    if (hasMoreWork && totals.calls.length >= config.maxLlmCallsPerRun) {
      totals.errors.push(callLimitMessage(config));
      return;
    }
    // The other batches can fail too. The guests must not wait for all these timeouts, also if this
    // batch gave some questions. A bank with 5 questions or more gets no seed question.
    if (hasLlmFailure) {
      totals.seeded += inTransaction(db, () => addSeedQuestions(deps, input));
      duplicates = createDuplicateGate(listQuestionKeys(db, document.buildingId));
    }
  }
}

// The rows of a run are the truth. A process that stopped lost its own counters.
const STORED_ACCEPTED =
  "(SELECT count(*) FROM questions q WHERE q.generation_run_id = r.id AND q.source = 'llm')";
const STORED_REJECTED = "(SELECT count(*) FROM generation_rejections j WHERE j.run_id = r.id)";
const STORED_COUNTS = `accepted = ${STORED_ACCEPTED}, rejected = ${STORED_REJECTED},
  candidates = ${STORED_ACCEPTED} + ${STORED_REJECTED},
  used_seed = EXISTS (SELECT 1 FROM questions q WHERE q.generation_run_id = r.id AND q.source = 'seed')`;

const CLOSE_OPEN_RUNS = `UPDATE generation_runs AS r SET status = 'failed', finished_at = :now,
  error = 'The process stopped during the run', ${STORED_COUNTS}
  WHERE status = 'running'`;

/** One worker runs one job at a time, so an older run of the document has no process. */
function closeOpenRuns(db: Database, now: Date, documentId: number): void {
  execute(db, `${CLOSE_OPEN_RUNS} AND document_id = :documentId`, {
    documentId,
    now: now.toISOString(),
  });
}

/** Closes each open run that no job will continue. */
export function closeAbandonedRuns(db: Database, now: Date): void {
  execute(
    db,
    `${CLOSE_OPEN_RUNS} AND NOT EXISTS (
       SELECT 1 FROM jobs
       WHERE kind = 'generate_questions' AND status IN ('queued', 'running')
         AND json_extract(payload, '$.documentId') = r.document_id)`,
    { now: now.toISOString() },
  );
}

function startRun(
  db: Database,
  now: Date,
  { documentId, strategy, questionsPerSection }: GenerationJob,
): number {
  const { lastInsertRowid } = execute(
    db,
    `INSERT INTO generation_runs (document_id, strategy, questions_per_section, status, started_at)
     VALUES (:documentId, :strategy, :questionsPerSection, 'running', :now)`,
    {
      documentId,
      strategy,
      questionsPerSection: questionsPerSection ?? null,
      now: now.toISOString(),
    },
  );
  return Number(lastInsertRowid);
}

function storeTries(
  db: Database,
  runId: number | null,
  { passages }: GenerationBatch,
  isComplete: boolean,
): void {
  for (const { section } of passages) {
    execute(
      db,
      "INSERT INTO generation_tries (run_id, section, complete) VALUES (:runId, :section, :complete)",
      { runId, section, complete: isComplete ? 1 : 0 },
    );
  }
}

/** Returns the final result of each candidate. */
function storeBatch(
  db: Database,
  now: Date,
  { result, origin, totals }: { result: BatchResult; origin: Origin; totals: Totals },
): GateResult[] {
  const rejections = [...result.rejections];
  const accepted: GateResult[] = [];
  for (const item of result.accepted) {
    if (addQuestion(db, item, { ...origin, source: "llm", now })) {
      accepted.push({ gate: "accepted", reason: null, candidate: item.question });
    } else {
      rejections.push(lateDuplicate(item));
    }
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
  totals.accepted += accepted.length;
  totals.rejected += rejections.length;
  totals.errors.push(...result.errors);
  totals.calls.push(...result.calls);
  totals.verdicts.push(...result.verdicts);
  return [...accepted, ...rejections];
}

/** Another job can add the same question while this job waits for the LLM. */
function lateDuplicate({ question }: AcceptedQuestion): Rejection {
  return {
    gate: "duplicate",
    reason: "The bank got this question during the run",
    candidate: question,
  };
}

/**
 * The reviewed questions are the fallback if the bank is too small for a quiz.
 * Returns the number of added questions.
 */
function addSeedQuestions(
  { db, now, random }: Dependencies,
  input: { document: StoredDocument; rules: HouseRules; origin: Origin; totals: Totals },
): number {
  const { document, rules, origin, totals } = input;
  const bankSize = listActiveQuestions(db, document.id).length;
  if (bankSize >= MIN_QUIZ_LENGTH || !isCurrentDocument(db, document)) return 0;
  if (totals.errors.length === 0) {
    totals.errors.push(`The bank has only ${bankSize} questions after the run`);
  }
  let seeded = 0;
  const bank = listQuestionKeys(db, document.buildingId);
  for (const item of loadSeedQuestions(document.markdown, rules, { bank, random })) {
    if (addQuestion(db, item, { ...origin, source: "seed", now: now() })) seeded++;
  }
  return seeded;
}

function finishRun(db: Database, now: Date, runId: number, totals: Totals): void {
  const { errors, calls } = totals;
  const modelsFor = (purpose: LlmCall["purpose"]) => {
    const answered = calls.filter((call) => call.purpose === purpose && call.outcome === "ok");
    return [...new Set(answered.map(({ model }) => model))].join(", ") || null;
  };
  execute(
    db,
    `UPDATE generation_runs AS r SET status = :status, generator_model = :generatorModel,
       verifier_model = :verifierModel, ${STORED_COUNTS}, error = :error,
       finished_at = :now
     WHERE id = :runId`,
    {
      runId,
      status: errors.length > 0 ? "failed" : "completed",
      generatorModel: modelsFor("generate"),
      verifierModel: modelsFor("verify"),
      error: errors.join("\n") || null,
      now: now.toISOString(),
    },
  );
}
