import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { sha256 } from "../domain/hash.ts";

const MIGRATIONS_FOLDER = join(import.meta.dirname, "../../migrations");

export type Database = DatabaseSync;

/** Opens the SQLite file and applies the migrations. The path ":memory:" is for tests. */
export function openDatabase(path: string, migrationsFolder = MIGRATIONS_FOLDER): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // Without recursive_triggers, INSERT OR REPLACE deletes a row and no delete trigger runs.
  db.exec(`PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;`);
  migrate(db, path, migrationsFolder);
  return db;
}

/**
 * Runs each migration file one time. `user_version` holds the number of the last one. The hash of
 * each file shows if a person changed it later. The tables then differ from what the code expects.
 */
function migrate(db: Database, path: string, folder: string): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS migrations (file TEXT PRIMARY KEY, sha256 TEXT NOT NULL) STRICT",
  );
  const { version } = queryOne<{ version: number }>(
    db,
    "SELECT user_version AS version FROM pragma_user_version",
  )!;
  const applied = new Map(
    queryAll<{ file: string; sha256: string }>(db, "SELECT file, sha256 FROM migrations").map(
      (row) => [row.file, row.sha256],
    ),
  );
  // macOS adds a .DS_Store file to a folder that a person opens in the Finder.
  const files = readdirSync(folder).filter((file) => file.endsWith(".sql"));
  for (const file of files.toSorted()) {
    const number = Number.parseInt(file, 10);
    const sql = readFileSync(join(folder, file), "utf8");
    if (number > version) {
      inTransaction(db, () => {
        db.exec(`${sql}\nPRAGMA user_version = ${number};`);
        execute(db, "INSERT INTO migrations (file, sha256) VALUES (:file, :hash)", {
          file,
          hash: sha256(sql),
        });
      });
    } else if (applied.get(file) !== sha256(sql)) {
      throw new Error(
        `The migration ${file} changed after this database used it. ` +
          `In development, delete the local database file ${path} and start again. ` +
          `In production, restore the migration file from git, and do not delete the database.`,
      );
    }
  }
}

/**
 * Runs the function in one transaction. The function must be synchronous: all requests share
 * one connection, so an `await` here would let another request write into this transaction.
 */
export function inTransaction<T>(db: Database, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

type Parameters = Record<string, SQLInputValue>;

// SQLite returns untyped rows. The caller gives the type that matches the SELECT list.
export function queryOne<T>(db: Database, sql: string, parameters: Parameters = {}): T | undefined {
  return db.prepare(sql).get(parameters) as T | undefined;
}

export function queryAll<T>(db: Database, sql: string, parameters: Parameters = {}): T[] {
  return db.prepare(sql).all(parameters) as T[];
}

export function execute(db: Database, sql: string, parameters: Parameters = {}) {
  return db.prepare(sql).run(parameters);
}
