import { type Building, findBuildingByUrl, getBuilding, saveHouseRules } from "../db/buildings.ts";
import type { Dependencies } from "../dependencies.ts";
import { parseHouseRules } from "../domain/house-rules.ts";
import { findLimitProblem } from "../domain/passages.ts";
import { AppError } from "../errors.ts";
import { prepareQuestionBank } from "../generation/carry-over.ts";
import { describeError, enqueue } from "../jobs/queue.ts";
import { fetchMarkdown } from "../source/fetch-markdown.ts";

/**
 * Downloads the house rules, stores the version and prepares its question bank.
 * It registers a new URL and refreshes a known URL. If the download fails, the stored
 * document stays in use.
 */
export async function registerBuilding(
  deps: Dependencies,
  sourceUrl: string,
): Promise<{ building: Building; created: boolean }> {
  const { db, config, now } = deps;
  const markdown = await fetchMarkdown(sourceUrl, config.source);
  const rules = parseHouseRules(markdown);
  if (!rules) {
    throw new AppError(422, "source_rejected", "The source has no Markdown heading with text.");
  }
  const problem = findLimitProblem(rules.sections);
  if (problem) throw new AppError(422, "source_rejected", problem);
  const result = saveHouseRules(db, { sourceUrl, markdown, rules, now: now() });
  prepareQuestionBank(deps, result.building);
  scheduleRefresh(deps, result.building.id);
  return result;
}

/** The recurring job. It does nothing more if the source still has the same content. */
export async function refreshBuilding(deps: Dependencies, buildingId: number): Promise<void> {
  await registerBuilding(deps, getBuilding(deps.db, buildingId).sourceUrl);
}

/** Queues the next refresh, if the building has no pending one. */
export function scheduleRefresh({ db, config, now }: Dependencies, buildingId: number): void {
  enqueue(db, now(), {
    kind: "refresh_document",
    payload: { buildingId },
    dedupeKey: `building:${buildingId}`,
    runAt: new Date(now().getTime() + config.refreshIntervalMinutes * 60 * 1000),
  });
}

/** The query, the user name and the password of a URL can be secrets. The log must not hold them. */
function withoutSecrets(url: string): string {
  const parsed = URL.parse(url);
  return parsed ? `${parsed.origin}${parsed.pathname}` : "a malformed URL";
}

/**
 * Registers the configured URLs. One broken source does not stop the others or the app. A job
 * tries a new URL again. A known building needs no such job, because it has its recurring refresh.
 */
export async function registerConfiguredBuildings(deps: Dependencies): Promise<void> {
  for (const url of deps.config.houseRulesUrls) {
    try {
      const { building } = await registerBuilding(deps, url);
      deps.log({ event: "building_registered", slug: building.slug });
    } catch (error) {
      deps.log({
        event: "building_registration_failed",
        source: withoutSecrets(url),
        error: describeError(error),
      });
      if (findBuildingByUrl(deps.db, url)) continue;
      const job = { kind: "register_building", payload: { url }, dedupeKey: url } as const;
      enqueue(deps.db, deps.now(), job);
    }
  }
}
