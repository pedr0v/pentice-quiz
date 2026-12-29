import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const MIGRATIONS_FOLDER = join(import.meta.dirname, "../../migrations");

export type Database = DatabaseSync;

/** Opens the SQLite file and applies the migrations. The path ":memory:" is for tests. */
export function openDatabase(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // Without recursive_triggers, INSERT OR REPLACE deletes a row and no delete trigger runs.
  db.exec(`PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;`);
  migrate(db);
  return db;
}

/** Runs each migration file one time. `user_version` holds the number of the last one. */
function migrate(db: Database): void {
  const { version } = queryOne<{ version: number }>(
    db,
    "SELECT user_version AS version FROM pragma_user_version",
  )!;
  for (const file of readdirSync(MIGRATIONS_FOLDER).toSorted()) {
    const number = Number.parseInt(file, 10);
    if (number <= version) continue;
    const sql = readFileSync(join(MIGRATIONS_FOLDER, file), "utf8");
    inTransaction(db, () => db.exec(`${sql}\nPRAGMA user_version = ${number};`));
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
