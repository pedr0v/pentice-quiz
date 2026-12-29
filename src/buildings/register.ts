import { type Building, findBuildingByUrl, saveHouseRules } from "../db/buildings.ts";
import type { Dependencies } from "../dependencies.ts";
import { parseHouseRules } from "../domain/house-rules.ts";
import { AppError } from "../errors.ts";
import { ensureQuestionBank } from "../generation/run.ts";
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
  let markdown: string;
  try {
    markdown = await fetchMarkdown(sourceUrl, config.source);
  } catch (error) {
    // A restart can stop the first generation. The stored document still needs its bank.
    const known = findBuildingByUrl(db, sourceUrl);
    if (known) ensureQuestionBank(deps, known);
    throw error;
  }
  const rules = parseHouseRules(markdown);
  if (!rules) {
    throw new AppError(422, "source_rejected", "The source has no Markdown heading with text.");
  }
  const result = saveHouseRules(db, { sourceUrl, markdown, rules, now: now() });
  ensureQuestionBank(deps, result.building);
  return result;
}

/** Registers the configured URLs. One broken source does not stop the others or the app. */
export async function registerConfiguredBuildings(deps: Dependencies): Promise<void> {
  for (const url of deps.config.houseRulesUrls) {
    try {
      const { building } = await registerBuilding(deps, url);
      deps.log({ event: "building_registered", slug: building.slug });
    } catch (error) {
      deps.log({ event: "building_registration_failed", url, error: String(error) });
    }
  }
}
