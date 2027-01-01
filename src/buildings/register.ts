import { requestAudienceSuggestions } from "../audience-suggestions/job.ts";
import {
  type Building,
  changeSourceUrl,
  findBuildingByUrl,
  findReleasingBuilding,
  getBuilding,
  saveHouseRules,
} from "../db/buildings.ts";
import type { Database } from "../db/database.ts";
import type { Dependencies } from "../dependencies.ts";
import { type HouseRules, parseHouseRules } from "../domain/house-rules.ts";
import { findLimitProblem } from "../domain/passages.ts";
import { AppError } from "../errors.ts";
import { prepareQuestionBank } from "../generation/carry-over.ts";
import { describeError, enqueue } from "../jobs/queue.ts";
import { fetchMarkdown } from "../source/fetch-markdown.ts";

/**
 * Downloads the house rules, stores the version and prepares its question bank.
 * It registers a new URL and refreshes a known URL. If the download fails, the stored
 * document stays in use. A former URL of a building returns that building and reads nothing.
 */
export async function registerBuilding(
  deps: Dependencies,
  sourceUrl: string,
): Promise<{ building: Building; created: boolean }> {
  const moved = findMovedBuilding(deps, sourceUrl);
  if (moved) return moved;
  const source = await download(deps, sourceUrl);
  // Operations can move the building during the download.
  return findMovedBuilding(deps, sourceUrl) ?? store(deps, sourceUrl, source);
}

function findMovedBuilding({ db }: Dependencies, sourceUrl: string) {
  const building = findBuildingByUrl(db, sourceUrl);
  return building && building.sourceUrl !== sourceUrl ? { building, created: false } : null;
}

type Download = { markdown: string; rules: HouseRules };

async function download({ config }: Dependencies, sourceUrl: string): Promise<Download> {
  const markdown = await fetchMarkdown(sourceUrl, config.source);
  const rules = parseHouseRules(markdown);
  if (!rules) {
    throw new AppError(422, "source_rejected", "The source has no Markdown heading with text.");
  }
  const problem = findLimitProblem(rules);
  if (problem) throw new AppError(422, "source_rejected", problem);
  return { markdown, rules };
}

function store(deps: Dependencies, sourceUrl: string, source: Download, options?: RefreshOptions) {
  const result = saveHouseRules(deps.db, {
    sourceUrl,
    ...source,
    now: deps.now(),
    timeZone: deps.config.defaultTimeZone,
  });
  prepareQuestionBank(deps, result.building, options);
  requestAudienceSuggestions(deps, result.building.id, options);
  scheduleRefresh(deps, result.building.id);
  return result;
}

/** Operations skips the wait after a failed job, because a person decides about each call. */
type RefreshOptions = { skipsCooldown: boolean };

/**
 * The recurring job and the refresh by operations. It does nothing more if the source still has the
 * same content and the bank is complete.
 */
export async function refreshBuilding(
  deps: Dependencies,
  buildingId: number,
  options?: RefreshOptions,
): Promise<void> {
  const { sourceUrl } = getBuilding(deps.db, buildingId);
  const source = await download(deps, sourceUrl);
  // Operations can change the URL during the download. The old URL would make a second building.
  if (getBuilding(deps.db, buildingId).sourceUrl === sourceUrl) {
    store(deps, sourceUrl, source, options);
  }
}

/**
 * Gives a building another source URL. The URL identifies the building, so a registration of the
 * new URL would make a second one. The building keeps its statistics and its invites.
 */
export async function moveBuilding(
  deps: Dependencies,
  buildingId: number,
  sourceUrl: string,
): Promise<Building> {
  // A wrong URL fails here, and the building keeps the old one.
  const source = await download(deps, sourceUrl);
  const owner = findBuildingByUrl(deps.db, sourceUrl);
  if (owner && owner.id !== buildingId) {
    const message = `The building "${owner.slug}" uses this URL or used it before.`;
    throw new AppError(409, "source_in_use", message);
  }
  changeSourceUrl(deps.db, buildingId, sourceUrl);
  return store(deps, sourceUrl, source).building;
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
 * Operations can move a building back to a former URL, and the variable can still name the URL that
 * the building left. The variable then has no other URL of this building. If it has one, the URL
 * that the building left is for another building.
 */
function findBuildingBeforeMoveBack(db: Database, url: string, configuredUrls: readonly string[]) {
  const building = findReleasingBuilding(db, url);
  const isConfigured = configuredUrls.some(
    (other) => findBuildingByUrl(db, other)?.id === building?.id,
  );
  return isConfigured ? undefined : building;
}

/**
 * Registers the configured URLs. One broken source does not stop the others or the app. A job
 * tries a new URL again. A known building needs no such job, because it has its recurring refresh.
 */
export async function registerConfiguredBuildings(deps: Dependencies): Promise<void> {
  const { houseRulesUrls } = deps.config;
  for (const url of houseRulesUrls) {
    try {
      const building =
        findBuildingBeforeMoveBack(deps.db, url, houseRulesUrls) ??
        (await registerBuilding(deps, url)).building;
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
