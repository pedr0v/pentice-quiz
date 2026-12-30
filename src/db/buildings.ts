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

/**
 * Changes the URL and remembers the old one. A move back to a former URL can correct a wrong move, so
 * the building then releases the URL that it leaves. Another building can own that URL.
 */
export function changeSourceUrl(db: Database, id: number, sourceUrl: string): void {
  inTransaction(db, () => {
    const isMoveBack = findBuildingByUrl(db, sourceUrl) !== undefined;
    forgetFormerUrl(db, sourceUrl);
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

/** The current URL of a building is never a former URL of one. */
function forgetFormerUrl(db: Database, sourceUrl: string): void {
  execute(db, "DELETE FROM former_source_urls WHERE source_url = :sourceUrl", { sourceUrl });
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
 * Attempts that already started keep their own version.
 */
export function saveHouseRules(
  db: Database,
  input: { sourceUrl: string; markdown: string; rules: HouseRules; now: Date },
): { building: Building; created: boolean } {
  const { sourceUrl, markdown, rules } = input;
  const now = input.now.toISOString();
  const name = buildingName(rules.title);
  const contentHash = sha256(markdown);

  return inTransaction(db, () => {
    forgetFormerUrl(db, sourceUrl);
    // The slug of a known building stays the same when the title changes.
    const { changes } = execute(
      db,
      `INSERT INTO buildings (slug, name, source_url, created_at)
       VALUES (:slug, :name, :sourceUrl, :now) ON CONFLICT (source_url) DO NOTHING`,
      { slug: freeSlug(db, name), name, sourceUrl, now },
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
      `UPDATE buildings SET name = :name, last_checked_at = :now, current_document_id =
         (SELECT id FROM documents WHERE building_id = :id AND content_hash = :contentHash)
       WHERE id = :id`,
      { id, name, contentHash, now },
    );
    return { building: getBuilding(db, id), created: changes === 1 };
  });
}

/** "Harbor Lofts — House Rules" gives "Harbor Lofts". */
function buildingName(title: string): string {
  // A pattern with two free runs of spaces needs quadratic time on a title with many spaces.
  return title.replace(/\s+/g, " ").split(/ [-\u2013\u2014:|] /)[0]!;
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
