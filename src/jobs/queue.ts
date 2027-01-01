import { inspect } from "node:util";
import type { StrategyName } from "../generation/strategies.ts";
import { type Database, execute, inTransaction, queryAll, queryOne } from "../db/database.ts";

/** The payload of each job kind. It holds no content. The handler reads the current data. */
export type JobPayloads = {
  generate_questions: {
    documentId: number;
    strategy: StrategyName;
    /** The target of `by_section`. Without it, the strategy uses its default. */
    questionsPerSection?: number;
  };
  /** `skipsCooldown` is for the generation job after it. A person asked for the questions. */
  carry_over_questions: { documentId: number; skipsCooldown?: boolean };
  register_building: { url: string };
  refresh_document: { buildingId: number };
  /** Reads the rules of the review list that have no suggestion. */
  suggest_audiences: { buildingId: number };
  expire_attempts: Record<string, never>;
};
export type JobKind = keyof JobPayloads;

export type JobStatus = "queued" | "running" | "succeeded" | "failed";

export type Job = {
  id: number;
  kind: JobKind;
  payload: JobPayloads[JobKind];
  dedupeKey: string;
  status: JobStatus;
  /** The number of claims that count toward `maxAttempts`. */
  attempts: number;
  /** The number of all claims. It identifies the claim: see `ownedBy`. */
  claims: number;
  maxAttempts: number;
  runAt: string;
  leaseUntil: string | null;
  lastError: string | null;
  createdAt: string;
  finishedAt: string | null;
};

type JobRow = Omit<Job, "payload"> & { payload: string };

const JOB_COLUMNS = `id, kind, payload, dedupe_key AS dedupeKey, status, attempts, claims,
  max_attempts AS maxAttempts, run_at AS runAt, lease_until AS leaseUntil,
  last_error AS lastError, created_at AS createdAt, finished_at AS finishedAt`;

const MAX_ATTEMPTS = 5;
// The waits are 30 s, 2 min, 8 min and 32 min.
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_FACTOR = 4;
const MAX_ERROR_LENGTH = 2000;
const LISTED_JOBS = 100;

/** A handler throws this error if a retry cannot help. The job fails immediately. */
export class PermanentJobError extends Error {}

/** Only a restart with a key can repair this error. The job made no call. */
export class NoApiKeyError extends PermanentJobError {}

const NO_API_KEY_CODE = "no_api_key";

const errorCode = (error: unknown) => (error instanceof NoApiKeyError ? NO_API_KEY_CODE : null);

/** Adds a job. Returns false if the same work is already queued or running. */
export function enqueue<K extends JobKind>(
  db: Database,
  now: Date,
  job: { kind: K; payload: JobPayloads[K]; dedupeKey: string; runAt?: Date },
): boolean {
  const { changes } = execute(
    db,
    `INSERT INTO jobs (kind, payload, dedupe_key, status, max_attempts, run_at, created_at)
     VALUES (:kind, :payload, :dedupeKey, 'queued', :maxAttempts, :runAt, :now)
     ON CONFLICT DO NOTHING`,
    {
      kind: job.kind,
      payload: JSON.stringify(job.payload),
      dedupeKey: job.dedupeKey,
      maxAttempts: MAX_ATTEMPTS,
      runAt: (job.runAt ?? now).toISOString(),
      now: now.toISOString(),
    },
  );
  return changes === 1;
}

/**
 * Takes the oldest job that is due. A running job with an expired lease is also due, because
 * the process that claimed it stopped. One statement selects and changes the row, so two
 * workers cannot claim the same job.
 */
export function claimNextJob(db: Database, now: Date, leaseMs: number): Job | undefined {
  const row = queryOne<JobRow>(
    db,
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, claims = claims + 1,
       lease_until = :leaseUntil
     WHERE id = (
       SELECT id FROM jobs
       WHERE (status = 'queued' AND run_at <= :now) OR (status = 'running' AND lease_until <= :now)
       ORDER BY run_at, id LIMIT 1
     )
     RETURNING ${JOB_COLUMNS}`,
    { now: now.toISOString(), leaseUntil: leaseEnd(now, leaseMs) },
  );
  return row && parseJob(row);
}

/**
 * A worker can lose its lease, for example if the clock jumps. Then another worker claims the
 * job and increments `claims`. The old worker matches no row, so it cannot change the job.
 */
const ownedBy = "id = :id AND status = 'running' AND claims = :claims";

export function extendLease(db: Database, now: Date, job: Job, leaseMs: number): void {
  const { id, claims } = job;
  execute(db, `UPDATE jobs SET lease_until = :leaseUntil WHERE ${ownedBy}`, {
    id,
    claims,
    leaseUntil: leaseEnd(now, leaseMs),
  });
}

/** Closes a job. A recurring job gets its next run in the same transaction. */
export function finishJob(
  db: Database,
  now: Date,
  job: Job,
  { failure, repeatMs }: { failure?: { error: unknown }; repeatMs?: number } = {},
): void {
  inTransaction(db, () => {
    const { changes } = execute(
      db,
      `UPDATE jobs SET status = :status, last_error = coalesce(:error, last_error),
         error_code = :errorCode, lease_until = NULL, finished_at = :now
       WHERE ${ownedBy}`,
      {
        id: job.id,
        claims: job.claims,
        status: failure ? "failed" : "succeeded",
        error: failure ? describeError(failure.error) : null,
        errorCode: errorCode(failure?.error),
        now: now.toISOString(),
      },
    );
    if (changes === 0 || repeatMs === undefined) return;
    // A recurring job makes one row per run. Only the last succeeded row is useful.
    execute(
      db,
      `DELETE FROM jobs WHERE kind = :kind AND dedupe_key = :dedupeKey
         AND status = 'succeeded' AND id <> :id`,
      { kind: job.kind, dedupeKey: job.dedupeKey, id: job.id },
    );
    enqueue(db, now, { ...job, runAt: new Date(now.getTime() + repeatMs) });
  });
}

/** Queues a failed job again with an exponential backoff. */
export function retryJob(db: Database, now: Date, job: Job, error: string): void {
  const delayMs = BACKOFF_BASE_MS * BACKOFF_FACTOR ** (job.attempts - 1);
  execute(
    db,
    `UPDATE jobs SET status = 'queued', run_at = :runAt, lease_until = NULL, last_error = :error
     WHERE ${ownedBy}`,
    {
      id: job.id,
      claims: job.claims,
      runAt: new Date(now.getTime() + delayMs).toISOString(),
      error,
    },
  );
}

/** Returns an unfinished job to the queue when the process stops. The claim does not count. */
export function releaseJob(db: Database, now: Date, { id, claims }: Job): void {
  execute(
    db,
    `UPDATE jobs SET status = 'queued', attempts = attempts - 1, run_at = :now, lease_until = NULL
     WHERE ${ownedBy}`,
    { id, claims, now: now.toISOString() },
  );
}

/** True if the same work was queued after the given time, in any state. */
export function hasJobSince(
  db: Database,
  { kind, dedupeKey }: Pick<Job, "kind" | "dedupeKey">,
  since: Date,
): boolean {
  const sql = `SELECT 1 FROM jobs
    WHERE kind = :kind AND dedupe_key = :dedupeKey AND created_at > :since`;
  return queryOne(db, sql, { kind, dedupeKey, since: since.toISOString() }) !== undefined;
}

export function hasFailedJob(
  db: Database,
  { kind, dedupeKey }: Pick<Job, "kind" | "dedupeKey">,
): boolean {
  const sql =
    "SELECT 1 FROM jobs WHERE kind = :kind AND dedupe_key = :dedupeKey AND status = 'failed'";
  return queryOne(db, sql, { kind, dedupeKey }) !== undefined;
}

/**
 * True if the same work failed all its tries after the given time. Models with an error usually
 * still have it one hour later. A job without a key made no call, so it does not count.
 */
export function hasFailedCalls(
  db: Database,
  { kind, dedupeKey }: Pick<Job, "kind" | "dedupeKey">,
  since: Date,
): boolean {
  const sql = `SELECT 1 FROM jobs
    WHERE kind = :kind AND dedupe_key = :dedupeKey AND status = 'failed'
      AND finished_at > :since AND error_code IS NOT :noApiKey`;
  const parameters = { kind, dedupeKey, since: since.toISOString(), noApiKey: NO_API_KEY_CODE };
  return queryOne(db, sql, parameters) !== undefined;
}

/**
 * True if the same work failed without a key, and no question of the building retired later. A new
 * job would then change nothing.
 */
export function hasFailedWithoutKey(
  db: Database,
  { kind, dedupeKey }: Pick<Job, "kind" | "dedupeKey">,
  buildingId: number,
): boolean {
  const sql = `SELECT 1 FROM jobs j
    WHERE j.kind = :kind AND j.dedupe_key = :dedupeKey AND j.status = 'failed'
      AND j.error_code = :noApiKey
      AND NOT EXISTS (SELECT 1 FROM questions q
                      WHERE q.building_id = :buildingId AND q.retired_at > j.finished_at)`;
  const parameters = { kind, dedupeKey, buildingId, noApiKey: NO_API_KEY_CODE };
  return queryOne(db, sql, parameters) !== undefined;
}

/** The newest jobs first. A job without a building, such as `expire_attempts`, is for all of them. */
export function listJobs(
  db: Database,
  { status, buildingId }: { status?: JobStatus | undefined; buildingId?: number | undefined } = {},
): Job[] {
  return queryAll<JobRow>(
    db,
    `SELECT ${JOB_COLUMNS} FROM jobs
     WHERE (:status IS NULL OR status = :status)
       AND (:buildingId IS NULL OR payload = '{}' OR payload ->> 'buildingId' = :buildingId
         OR payload ->> 'documentId' IN (SELECT id FROM documents WHERE building_id = :buildingId))
     ORDER BY id DESC LIMIT ${LISTED_JOBS}`,
    { status: status ?? null, buildingId: buildingId ?? null },
  ).map(parseJob);
}

/** JavaScript can throw any value, not only an Error. */
export function describeError(error: unknown): string {
  const text =
    error instanceof Error ? error.message : typeof error === "string" ? error : inspect(error);
  return text.slice(0, MAX_ERROR_LENGTH);
}

function parseJob(row: JobRow): Job {
  return { ...row, payload: JSON.parse(row.payload) };
}

function leaseEnd(now: Date, leaseMs: number): string {
  return new Date(now.getTime() + leaseMs).toISOString();
}
