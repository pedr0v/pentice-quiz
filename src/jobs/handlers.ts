import { expireAttempts } from "../attempts/attempts.ts";
import type { Config } from "../config.ts";
import type { Dependencies } from "../dependencies.ts";
import { runGeneration } from "../generation/run.ts";
import { enqueue, type JobKind, type JobPayloads } from "./queue.ts";

/**
 * A job can run more than one time, because a process can stop before it closes the job.
 * Each handler must give the same result after a second run.
 */
export type JobHandlers = {
  [K in JobKind]: {
    run: (deps: Dependencies, payload: JobPayloads[K]) => void | Promise<void>;
    /** Only a recurring job has this function. */
    repeatMs?: (config: Config) => number;
  };
};

const EXPIRE_INTERVAL_MS = 10 * 60 * 1000;

export const JOB_HANDLERS: JobHandlers = {
  generate_questions: { run: (deps, { documentId }) => runGeneration(deps, documentId) },
  expire_attempts: {
    run: ({ db, now }) => expireAttempts(db, now()),
    repeatMs: () => EXPIRE_INTERVAL_MS,
  },
};

/** Makes sure that each recurring job has a next run. The app calls it at boot. */
export function scheduleRecurringJobs({ db, now }: Dependencies): void {
  enqueue(db, now(), { kind: "expire_attempts", payload: {}, dedupeKey: "all" });
}
