import { setTimeout as sleep } from "node:timers/promises";
import type { Dependencies } from "../dependencies.ts";
import { JOB_HANDLERS, type JobHandlers } from "./handlers.ts";
import {
  claimNextJob,
  describeError,
  extendLease,
  finishJob,
  type Job,
  PermanentJobError,
  releaseJob,
  retryJob,
} from "./queue.ts";

const LEASE_MS = 60_000;
const POLL_MS = 1000;

export type Worker = {
  /** Stops the claims and waits for the running job, but not longer than the limit. */
  stop: (limitMs: number) => Promise<void>;
};

/** Runs the jobs one after the other, because free models have low rate limits. */
export function startWorker(
  deps: Dependencies,
  handlers: JobHandlers = JOB_HANDLERS,
  pollMs: number = POLL_MS,
): Worker {
  const { db, now, log } = deps;
  const stopping = new AbortController();
  let current: Job | undefined;

  async function loop(): Promise<void> {
    while (!stopping.signal.aborted) {
      try {
        current = claimNextJob(db, now(), LEASE_MS);
        if (current) {
          await runJob(deps, handlers, current);
          continue;
        }
      } catch (error) {
        // The loop must continue after a database error. The lease protects the job.
        log({ event: "worker_error", error: describeError(error) });
      } finally {
        current = undefined;
      }
      await sleep(pollMs, undefined, { signal: stopping.signal }).catch(() => {});
    }
  }
  const finished = loop();

  return {
    async stop(limitMs) {
      stopping.abort();
      await Promise.race([finished, sleep(limitMs, undefined, { ref: false })]);
      if (!current) return;
      releaseJob(db, now(), current);
      log({ event: "job_released", jobId: current.id, kind: current.kind });
    },
  };
}

/** Runs one due job. Returns false if no job is due. The tests use it without the loop. */
export async function runNextJob(
  deps: Dependencies,
  handlers: JobHandlers = JOB_HANDLERS,
): Promise<boolean> {
  const job = claimNextJob(deps.db, deps.now(), LEASE_MS);
  if (!job) return false;
  await runJob(deps, handlers, job);
  return true;
}

async function runJob(deps: Dependencies, handlers: JobHandlers, job: Job): Promise<void> {
  const { db, now, log, config } = deps;
  // Another version of the app can write a kind that this version does not know.
  const handler: JobHandlers[Job["kind"]] | undefined = handlers[job.kind];
  const repeatMs = handler?.repeatMs?.(config);
  // An LLM job can be longer than one lease. The renewal stops when the process stops.
  const renewal = setInterval(() => {
    try {
      extendLease(db, now(), job, LEASE_MS);
    } catch (error) {
      log({ event: "lease_not_extended", jobId: job.id, error: describeError(error) });
    }
  }, LEASE_MS / 3);
  // This claim follows an expired lease. The job itself can be the reason for the stop.
  const hasNoAttemptLeft = job.attempts > job.maxAttempts;
  let failure: { error: unknown } | undefined;
  try {
    if (hasNoAttemptLeft) {
      throw new PermanentJobError("The process stopped during the last attempt");
    }
    if (!handler) throw new PermanentJobError(`Unknown job kind: ${job.kind}`);
    // The kind selects the handler and the payload type together. TypeScript cannot see this.
    await (handler.run as (deps: Dependencies, payload: unknown) => unknown)(deps, job.payload);
  } catch (error) {
    failure = { error };
  } finally {
    clearInterval(renewal);
  }

  const { id, kind, attempts } = job;
  if (!failure) {
    finishJob(db, now(), job, { repeatMs });
    log({ event: "job_succeeded", jobId: id, kind, attempts });
    return;
  }
  const error = describeError(failure.error);
  const isFinal = failure.error instanceof PermanentJobError || attempts >= job.maxAttempts;
  if (isFinal) finishJob(db, now(), job, { failure, repeatMs });
  else retryJob(db, now(), job, error);
  if (hasNoAttemptLeft) handler?.afterLastCrash?.(deps);
  log({ event: "job_failed", jobId: id, kind, attempts, willRetry: !isFinal, error });
}
