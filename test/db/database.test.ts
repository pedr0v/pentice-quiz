import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import {
  type Database,
  execute,
  inTransaction,
  openDatabase,
  queryAll,
} from "../../src/db/database.ts";
import { listBuildings, saveHouseRules } from "../../src/db/buildings.ts";
import { NOW } from "../support/fixtures.ts";

test("a second start keeps the data and does not run a migration again", () => {
  const folder = mkdtempSync(join(tmpdir(), "quiz-"));
  const path = join(folder, "data", "quiz.db");
  try {
    const first = openDatabase(path);
    save(first, "https://example.com/a.md", "# Oak House\n\nNo smoking.");
    first.close();
    const second = openDatabase(path);
    expect(listBuildings(second).map(({ slug }) => slug)).toEqual(["oak-house"]);
    second.close();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test.each([
  [
    "a changed migration",
    "UPDATE migrations SET sha256 = 'old' WHERE file = '002_jobs.sql'",
    "002",
  ],
  ["a database without the hashes", "DROP TABLE migrations", "001"],
])("%s stops the start and names the file", (_, change, number) => {
  const folder = mkdtempSync(join(tmpdir(), "quiz-"));
  const path = join(folder, "quiz.db");
  try {
    const db = openDatabase(path);
    db.exec(change);
    db.close();
    expect(() => openDatabase(path)).toThrow(
      new RegExp(
        `${number}_\\w+\\.sql .*development, delete .*quiz\\.db.*production, restore .*git.*do not delete`,
      ),
    );
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("a file that is not a migration does not stop the start", () => {
  const folder = mkdtempSync(join(tmpdir(), "quiz-"));
  const migrations = join(folder, "migrations");
  try {
    cpSync(join(import.meta.dirname, "../../migrations"), migrations, { recursive: true });
    writeFileSync(join(migrations, ".DS_Store"), "x");
    writeFileSync(join(migrations, "999_notes.sql.bak"), "not SQL");
    const db = openDatabase(join(folder, "quiz.db"), migrations);
    const files = queryAll<{ file: string }>(db, "SELECT file FROM migrations");
    expect(files.every(({ file }) => file.endsWith(".sql"))).toBe(true);
    db.close();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("an error in a transaction rolls back all its changes", () => {
  const db = openDatabase(":memory:");
  const run = () =>
    inTransaction(db, () => {
      execute(
        db,
        `INSERT INTO buildings (slug, name, source_url, created_at) VALUES ('a', 'A', 'u', 'now')`,
      );
      throw new Error("stop");
    });
  expect(run).toThrow("stop");
  expect(listBuildings(db)).toEqual([]);
});

test("a new content hash makes a new document version, and the slug stays", () => {
  const db = openDatabase(":memory:");
  const url = "https://example.com/a.md";
  const first = save(db, url, "# Oak House — Rules\n\nNo smoking.");
  const same = save(db, url, "# Oak House — Rules\n\nNo smoking.");
  const changed = save(db, url, "# Oak Residence — Rules\n\nNo pets.");
  expect(same.currentDocumentId).toBe(first.currentDocumentId);
  expect(changed.currentDocumentId).not.toBe(first.currentDocumentId);
  expect(changed).toMatchObject({ id: first.id, slug: "oak-house", name: "Oak Residence" });
  expect(queryAll(db, "SELECT id FROM documents")).toHaveLength(2);
});

test("two buildings with the same name get different slugs", () => {
  const db = openDatabase(":memory:");
  save(db, "https://example.com/a.md", "# Oak House\n\nNo smoking.");
  const second = save(db, "https://example.com/b.md", "# Oak House\n\nNo pets.");
  expect(second.slug).toBe("oak-house-2");
});

function save(db: Database, sourceUrl: string, markdown: string) {
  return saveHouseRules(db, { sourceUrl, markdown, rules: parseHouseRules(markdown)!, now: NOW })
    .building;
}
