import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import {
  type Database,
  execute,
  inTransaction,
  openDatabase,
  queryAll,
  queryOne,
} from "../../src/db/database.ts";
import { STRATEGY_NAMES } from "../../src/generation/strategies.ts";
import { listBuildings, saveHouseRules } from "../../src/db/buildings.ts";
import { addBuilding, completeAttempt, invite, NOW } from "../support/fixtures.ts";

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

test("the schema has no strategy name, so a new strategy needs no migration", () => {
  const schema = queryAll<{ sql: string | null }>(
    openDatabase(":memory:"),
    "SELECT sql FROM sqlite_master",
  );
  const names = STRATEGY_NAMES.filter((name) => schema.some(({ sql }) => sql?.includes(name)));
  expect(names).toEqual([]);
});

describe("a migration that rebuilds a table", () => {
  /** A database file with a submitted attempt. `migrate` opens it with one more migration. */
  function setup() {
    const folder = mkdtempSync(join(tmpdir(), "quiz-"));
    onTestFinished(() => rmSync(folder, { recursive: true }));
    const path = join(folder, "quiz.db");
    const migrations = join(folder, "migrations");
    cpSync(join(import.meta.dirname, "../../migrations"), migrations, { recursive: true });
    const db = openDatabase(path);
    const attemptId = completeAttempt(db, invite(db, addBuilding(db, "harbor-lofts")));
    const { sql } = queryOne<{ sql: string }>(
      db,
      "SELECT sql FROM sqlite_master WHERE name = 'attempts'",
    )!;
    db.close();
    /** SQLite drops the indexes and the triggers with the table, so a real file adds them again. */
    const rebuild = (rows: string) => `PRAGMA legacy_alter_table = ON;
      ${sql.replace("CREATE TABLE attempts", "CREATE TABLE new_attempts").replace("BETWEEN 5 AND 8", "BETWEEN 5 AND 9")};
      INSERT INTO new_attempts SELECT * FROM attempts ${rows};
      DROP TABLE attempts;
      ALTER TABLE new_attempts RENAME TO attempts;`;
    const migrate = (content: string) => {
      writeFileSync(join(migrations, "005_rebuild.sql"), content);
      return openDatabase(path, migrations);
    };
    return { path, attemptId, rebuild, migrate };
  }
  const CHILD_ROWS = `SELECT (SELECT count(*) FROM attempts) AS attempts,
    (SELECT count(*) FROM attempt_questions) AS questions, (SELECT count(*) FROM answers) AS answers`;

  test("keeps the rows of the child tables, and the foreign keys are on after it", () => {
    const { rebuild, migrate, attemptId } = setup();
    const db = migrate(rebuild(""));
    expect(queryOne(db, CHILD_ROWS)).toEqual({ attempts: 1, questions: 6, answers: 6 });
    expect(queryOne(db, "SELECT sql FROM sqlite_master WHERE name = 'attempts'")).toEqual({
      sql: expect.stringContaining("BETWEEN 5 AND 9"),
    });
    expect(queryOne(db, "PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
    expect(queryOne(db, "PRAGMA legacy_alter_table")).toEqual({ legacy_alter_table: 0 });
    const orphan = `INSERT INTO attempt_questions VALUES ('no-attempt', 0, 1, 1)`;
    expect(() => execute(db, orphan)).toThrow("FOREIGN KEY");
    expect(queryAll(db, "SELECT attempt_id FROM answer_facts")).toContainEqual({
      attempt_id: attemptId,
    });
    db.close();
  });

  test("fails and changes nothing if it breaks a reference", () => {
    const { path, rebuild, migrate } = setup();
    // The new table loses the attempt, but its questions and answers stay.
    expect(() => migrate(rebuild("WHERE false"))).toThrow(
      "005_rebuild.sql breaks a reference from attempt_questions to attempts.",
    );
    const db = openDatabase(path);
    expect(queryOne(db, CHILD_ROWS)).toEqual({ attempts: 1, questions: 6, answers: 6 });
    expect(queryOne(db, "PRAGMA user_version")).toEqual({ user_version: 4 });
    expect(queryAll(db, "SELECT file FROM migrations")).toHaveLength(4);
    db.close();
  });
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

test("a new content hash makes a new document version, and the slug and the name stay", () => {
  const db = openDatabase(":memory:");
  const url = "https://example.com/a.md";
  const first = save(db, url, "# Oak House — Rules\n\nNo smoking.");
  const same = save(db, url, "# Oak House — Rules\n\nNo smoking.");
  const changed = save(db, url, "# Oak Residence — Rules\n\nNo pets.");
  expect(same.currentDocumentId).toBe(first.currentDocumentId);
  expect(changed.currentDocumentId).not.toBe(first.currentDocumentId);
  expect(changed).toMatchObject({ id: first.id, slug: "oak-house", name: "Oak House" });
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
