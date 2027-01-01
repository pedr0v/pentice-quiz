import { getBuilding } from "../db/buildings.ts";
import { type Database, queryOne } from "../db/database.ts";
import type { Dependencies } from "../dependencies.ts";
import { enqueue, hasJobSince, type JobPayloads } from "../jobs/queue.ts";
import { listRulesWithoutSuggestion, saveSuggestions } from "../rule-updates/audiences.ts";
import { suggestAudiences } from "./suggest.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
// The source controls the number of rules and of versions, and each call can cost money. The two
// annex files have 77 rules. A person decides the rules above these limits without a suggestion.
const MAX_RULES_PER_JOB = 200;
const MAX_JOBS_PER_DAY = 6;

/**
 * Queues the job that suggests the audiences, if the review list has a rule without a suggestion.
 * Without an API key there is no job, because a person decides each audience at the desk.
 *
 * One job reads one version of the rules. The hourly refresh calls this function too, so a version
 * gets one job in a day. A person who reads the rules at the desk skips this wait. Nobody skips the
 * limit of jobs for one building.
 */
export function requestAudienceSuggestions(
  { db, llm, now }: Dependencies,
  buildingId: number,
  { skipsCooldown = false } = {},
): void {
  if (llm === null) return;
  const job = {
    kind: "suggest_audiences" as const,
    payload: { buildingId },
    dedupeKey: `document:${getBuilding(db, buildingId).currentDocumentId}`,
  };
  const dayStart = new Date(now().getTime() - DAY_MS);
  if (!skipsCooldown && hasJobSince(db, job, dayStart)) return;
  if (countJobsSince(db, buildingId, dayStart) >= MAX_JOBS_PER_DAY) return;
  // This check reads all the rules, so it comes last. The comparisons stay in memory for the next one.
  if (listRulesWithoutSuggestion(db, now(), buildingId).length === 0) return;
  enqueue(db, now(), job);
}

function countJobsSince(db: Database, buildingId: number, since: Date): number {
  return queryOne<{ count: number }>(
    db,
    `SELECT count(*) AS count FROM jobs WHERE kind = 'suggest_audiences'
       AND payload ->> 'buildingId' = :buildingId AND created_at > :since`,
    { buildingId, since: since.toISOString() },
  )!.count;
}

/**
 * Asks the model for the audience of each rule that has no suggestion, and stores the answers.
 * A second run reads only the rules that still have none. It throws for a retry only if the model
 * read a rule and gave no valid answer for it.
 */
export async function runAudienceSuggestions(
  deps: Dependencies,
  { buildingId }: JobPayloads["suggest_audiences"],
): Promise<void> {
  const { db, now } = deps;
  const rules = listRulesWithoutSuggestion(db, now(), buildingId).slice(0, MAX_RULES_PER_JOB);
  // A person can decide each rule before the job starts.
  if (rules.length === 0) return;
  const { suggestions, rulesRead } = await suggestAudiences(deps, rules);
  // The rules can change while the model works. The store step ignores a rule that left the list.
  saveSuggestions(db, now(), buildingId, suggestions);
  const missing = rulesRead - suggestions.length;
  // The queue tries again later. The desk is complete without the suggestions.
  if (missing > 0) {
    throw new Error(`The model gave no audience for ${missing} of ${rulesRead} rules.`);
  }
}
