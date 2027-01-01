import { DEFAULT_TIME_ZONE } from "../domain/calendar.ts";
import { sha256 } from "../domain/hash.ts";
import type { HouseRules } from "../domain/house-rules.ts";
import { type Database, execute, inTransaction, queryAll, queryOne } from "./database.ts";

export type Building = {
  id: number;
  slug: string;
  name: string;
  sourceUrl: string;
  currentDocumentId: number;
  lastCheckedAt: string;
  /** The first download of the current text. */
  rulesChangedAt: string;
};

export type StoredDocument = {
  id: number;
  buildingId: number;
  contentHash: string;
  markdown: string;
};

const BUILDING_COLUMNS = `id, slug, name, source_url AS sourceUrl,
  current_document_id AS currentDocumentId, last_checked_at AS lastCheckedAt,
  (SELECT fetched_at FROM documents WHERE id = current_document_id) AS rulesChangedAt`;

export function listBuildings(db: Database): Building[] {
  return queryAll(db, `SELECT ${BUILDING_COLUMNS} FROM buildings ORDER BY name`);
}

export function findBuilding(db: Database, slug: string): Building | undefined {
  return queryOne(db, `SELECT ${BUILDING_COLUMNS} FROM buildings WHERE slug = :slug`, { slug });
}

/** Also finds a building that moved. Its `sourceUrl` is then another URL. */
export function findBuildingByUrl(db: Database, sourceUrl: string): Building | undefined {
  return queryOne(
    db,
    `SELECT ${BUILDING_COLUMNS} FROM buildings WHERE source_url = :sourceUrl
       OR id = (SELECT building_id FROM former_source_urls
                WHERE source_url = :sourceUrl AND is_released = 0)`,
    { sourceUrl },
  );
}

/** Finds the building that left this URL with a move back, if no other building took the URL. */
export function findReleasingBuilding(db: Database, sourceUrl: string): Building | undefined {
  return queryOne(
    db,
    `SELECT ${BUILDING_COLUMNS} FROM buildings
     WHERE id = (SELECT building_id FROM former_source_urls
                 WHERE source_url = :sourceUrl AND is_released = 1)`,
    { sourceUrl },
  );
}

export function getBuilding(db: Database, id: number): Building {
  return queryOne<Building>(db, `SELECT ${BUILDING_COLUMNS} FROM buildings WHERE id = :id`, {
    id,
  })!;
}

/** The time zone decides the calendar date of a stay and of a delivery. */
export function getTimeZone(db: Database, id: number): string {
  return queryOne<{ timeZone: string }>(
    db,
    "SELECT time_zone AS timeZone FROM buildings WHERE id = :id",
    { id },
  )!.timeZone;
}

export function setTimeZone(db: Database, id: number, timeZone: string): void {
  execute(db, "UPDATE buildings SET time_zone = :timeZone WHERE id = :id", { id, timeZone });
}

/**
 * Changes the URL and remembers the old one. A move back to a former URL can correct a wrong move, so
 * the building then releases the URL that it leaves. Another building can own that URL.
 */
export function changeSourceUrl(db: Database, id: number, sourceUrl: string): void {
  inTransaction(db, () => {
    const isMoveBack = findBuildingByUrl(db, sourceUrl) !== undefined;
    execute(
      db,
      `INSERT INTO former_source_urls (source_url, building_id, is_released)
       SELECT source_url, id, :isReleased FROM buildings
       WHERE id = :id AND source_url <> :sourceUrl`,
      { id, sourceUrl, isReleased: isMoveBack ? 1 : 0 },
    );
    execute(db, "UPDATE buildings SET source_url = :sourceUrl WHERE id = :id", { id, sourceUrl });
  });
}

export function getDocument(db: Database, id: number): StoredDocument {
  return queryOne<StoredDocument>(
    db,
    `SELECT id, building_id AS buildingId, content_hash AS contentHash, markdown
     FROM documents WHERE id = :id`,
    { id },
  )!;
}

/** An old version stays in the database for the attempts that started with it. */
export function isCurrentDocument(db: Database, { id, buildingId }: StoredDocument): boolean {
  return getBuilding(db, buildingId).currentDocumentId === id;
}

/**
 * Stores the fetched house rules. A new content hash makes a new document version.
 * Attempts that already started keep their own version. The time zone is for a new building only.
 */
export function saveHouseRules(
  db: Database,
  input: {
    sourceUrl: string;
    markdown: string;
    rules: HouseRules;
    now: Date;
    timeZone?: string;
  },
): { building: Building; created: boolean } {
  const { sourceUrl, markdown, rules, timeZone = DEFAULT_TIME_ZONE } = input;
  const now = input.now.toISOString();
  const name = buildingName(rules.title);
  const contentHash = sha256(markdown);

  return inTransaction(db, () => {
    // The current URL of a building is never a former URL.
    execute(db, "DELETE FROM former_source_urls WHERE source_url = :sourceUrl", { sourceUrl });
    // The name and the slug of a known building stay the same when the title changes. The name is in
    // the text that a guest gets, and no person reviews a new title.
    const { changes } = execute(
      db,
      `INSERT INTO buildings (slug, name, source_url, created_at, time_zone)
       VALUES (:slug, :name, :sourceUrl, :now, :timeZone) ON CONFLICT (source_url) DO NOTHING`,
      { slug: freeSlug(db, name), name, sourceUrl, now, timeZone },
    );
    const { id } = queryOne<{ id: number }>(
      db,
      "SELECT id FROM buildings WHERE source_url = :sourceUrl",
      { sourceUrl },
    )!;
    execute(
      db,
      `INSERT INTO documents (building_id, content_hash, markdown, fetched_at)
       VALUES (:id, :contentHash, :markdown, :now)
       ON CONFLICT (building_id, content_hash) DO NOTHING`,
      { id, contentHash, markdown, now },
    );
    execute(
      db,
      `UPDATE buildings SET last_checked_at = :now, current_document_id =
         (SELECT id FROM documents WHERE building_id = :id AND content_hash = :contentHash)
       WHERE id = :id`,
      { id, contentHash, now },
    );
    return { building: getBuilding(db, id), created: changes === 1 };
  });
}

// A hyphen needs a space next to it, because "Coach-House Rules" is a name.
const SEPARATOR = "(?: ?[\u2012-\u2015:,|] ?| [-\u2010\u2011] ?|[-\u2010\u2011] )";
const RULES_AT_START = new RegExp(`^house rules${SEPARATOR}`, "i");
const RULES_AT_END = new RegExp(`${SEPARATOR}house rules$`, "i");

/** "Harbor Lofts — House Rules" and "House Rules: Harbor Lofts" give "Harbor Lofts". */
function buildingName(title: string): string {
  // A pattern with two free runs of spaces needs quadratic time on a title with many spaces.
  const line = title.replace(/\s+/g, " ").trim();
  const name = line.replace(RULES_AT_START, "").replace(RULES_AT_END, "");
  // "House Rules: 2026" has no name next to these words.
  if (!/\p{L}/u.test(name)) return line;
  return name.split(/ [-\u2013\u2014:|] /)[0]!;
}

// The routes accept 100 characters. The rest is for the number of a copy.
const MAX_SLUG_LENGTH = 80;

function freeSlug(db: Database, name: string): string {
  const base =
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, MAX_SLUG_LENGTH)
      .replace(/^-|-$/g, "") || "building";
  let slug = base;
  for (let copy = 2; findBuilding(db, slug); copy++) slug = `${base}-${copy}`;
  return slug;
}
