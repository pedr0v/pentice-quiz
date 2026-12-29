import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createDuplicateGate, runDeterministicGates } from "../domain/gates.ts";
import { sha256 } from "../domain/hash.ts";
import type { HouseRules } from "../domain/house-rules.ts";
import { type QuestionKeys, toQuestion } from "../domain/question.ts";
import type { Random } from "../domain/random.ts";
import { normalizeText } from "../domain/text.ts";
import type { AcceptedQuestion } from "./generate.ts";

const SEED_FOLDER = join(import.meta.dirname, "../../seed");

type SeedFile = { textHash: string; questions: unknown[] };

/**
 * The reviewed questions for this document, or an empty list. The hash ignores line wraps,
 * line ends and emphasis, because they do not change a rule. One other word gives another hash.
 */
export function readSeedCandidates(markdown: string, folder = SEED_FOLDER): unknown[] {
  const textHash = sha256(normalizeText(markdown));
  for (const file of readdirSync(folder)) {
    // An operating system can add its own files, such as .DS_Store.
    if (!file.endsWith(".json")) continue;
    const seed: SeedFile = JSON.parse(readFileSync(join(folder, file), "utf8"));
    if (seed.textHash === textHash) return seed.questions;
  }
  return [];
}

/**
 * Seed questions pass gates 1 to 4 here. The app does not send them to gate 5, so the seed bank works
 * without an LLM. The answers were reviewed against the annex text, and the live eval sends
 * them to the verifier.
 */
export function loadSeedQuestions(
  markdown: string,
  rules: HouseRules,
  { bank = [], random }: { bank?: readonly QuestionKeys[]; random: Random },
): AcceptedQuestion[] {
  const duplicates = createDuplicateGate(bank);
  const accepted: AcceptedQuestion[] = [];
  for (const candidate of readSeedCandidates(markdown)) {
    const gates = runDeterministicGates(candidate, rules.sections);
    if (!gates.ok) continue;
    const question = toQuestion(gates.candidate, gates.section, random);
    if (duplicates.check(question)) continue;
    duplicates.record(question);
    accepted.push({ question, section: gates.section });
  }
  return accepted;
}
