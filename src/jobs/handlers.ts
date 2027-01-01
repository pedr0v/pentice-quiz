import { expireAttempts } from "../attempts/attempts.ts";
import { runAudienceSuggestions } from "../audience-suggestions/job.ts";
import { refreshBuilding, registerBuilding, scheduleRefresh } from "../buildings/register.ts";
import type { Config } from "../config.ts";
import { listBuildings } from "../db/buildings.ts";
import type { Dependencies } from "../dependencies.ts";
import { carryOverQuestions } from "../generation/carry-over.ts";
import { closeAbandonedRuns, runGeneration } from "../generation/run.ts";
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
    /** Runs after the process stopped during the last attempt, because `run` cannot clean up. */
    afterLastCrash?: (deps: Dependencies) => void;
  };
};

const EXPIRE_INTERVAL_MS = 10 * 60 * 1000;

export const JOB_HANDLERS: JobHandlers = {
  generate_questions: {
    run: runGeneration,
    afterLastCrash: ({ db, now }) => closeAbandonedRuns(db, now()),
  },
  carry_over_questions: { run: carryOverQuestions },
  register_building: {
    run: async (deps, { url }) => {
      await registerBuilding(deps, url);
    },
  },
  refresh_document: {
    run: (deps, { buildingId }) => refreshBuilding(deps, buildingId),
    repeatMs: ({ refreshIntervalMinutes }) => refreshIntervalMinutes * 60 * 1000,
  },
  suggest_audiences: { run: runAudienceSuggestions },
  expire_attempts: {
    run: ({ db, now }) => expireAttempts(db, now()),
    repeatMs: () => EXPIRE_INTERVAL_MS,
  },
};

/** Makes sure that each recurring job has a next run. The app calls it at boot. */
export function scheduleRecurringJobs(deps: Dependencies): void {
  const { db, now } = deps;
  enqueue(db, now(), { kind: "expire_attempts", payload: {}, dedupeKey: "all" });
  for (const { id } of listBuildings(db)) scheduleRefresh(deps, id);
}
