import type { LangfuseClient } from "@langfuse/client";
import type { Config } from "./config.ts";
import type { Database } from "./db/database.ts";
import type { Random } from "./domain/random.ts";
import type { Llm } from "./generation/generate.ts";

export type Log = (entry: { event: string; [key: string]: unknown }) => void;

/** Everything that the app gets from outside. The tests give an in-memory database and fakes. */
export type Dependencies = {
  db: Database;
  config: Config;
  /** Null if no API key is configured. */
  llm: Llm | null;
  /** Receives the scores. Null if no Langfuse key is configured. */
  langfuse: LangfuseClient | null;
  now: () => Date;
  /** Decides the order of the options of a new question. */
  random: Random;
  log: Log;
};

/** Writes one JSON line per entry. */
export const logToStdout: Log = (entry) => {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));
};
