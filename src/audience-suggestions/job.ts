import { getBuilding } from "../db/buildings.ts";
import type { Dependencies } from "../dependencies.ts";
import { enqueue, hasJobSince, type JobPayloads } from "../jobs/queue.ts";
import { listRulesWithoutSuggestion, saveSuggestions } from "../rule-updates/audiences.ts";
import { suggestAudiences } from "./suggest.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Queues the job that suggests the audiences, if the review list has a rule without a suggestion.
 * Without an API key there is no job, because a person decides each audience at the desk.
 *
 * One job reads one version of the rules. The hourly refresh calls this function too, so a version
 * gets one job in a day. A person who reads the rules at the desk skips this wait.
 */
export function requestAudienceSuggestions(
  { db, llm, now }: Dependencies,
  buildingId: number,
  { skipsCooldown = false } = {},
): void {
  if (llm === null) return;
  if (listRulesWithoutSuggestion(db, now(), buildingId).length === 0) return;
  const job = {
    kind: "suggest_audiences" as const,
    payload: { buildingId },
    dedupeKey: `document:${getBuilding(db, buildingId).currentDocumentId}`,
  };
  const dayStart = new Date(now().getTime() - DAY_MS);
  if (!skipsCooldown && hasJobSince(db, job, dayStart)) return;
  enqueue(db, now(), job);
}

/**
 * Asks the model for the audience of each rule that has no suggestion, and stores the answers.
 * A second run reads only the rules that still have none.
 */
export async function runAudienceSuggestions(
  deps: Dependencies,
  { buildingId }: JobPayloads["suggest_audiences"],
): Promise<void> {
  const { db, now } = deps;
  const rules = listRulesWithoutSuggestion(db, now(), buildingId);
  // A person can decide each rule before the job starts.
  if (rules.length === 0) return;
  const suggestions = await suggestAudiences(deps, rules);
  // The rules can change while the model works. The store step ignores a rule that left the list.
  saveSuggestions(db, now(), buildingId, suggestions);
  const missing = rules.length - suggestions.length;
  // The queue tries again later. The desk is complete without the suggestions.
  if (missing > 0) {
    throw new Error(`The model gave no audience for ${missing} of ${rules.length} rules.`);
  }
}
