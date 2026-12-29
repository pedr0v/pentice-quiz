import { readdirSync, readFileSync } from "node:fs";
import { createDuplicateGate, runDeterministicGates } from "../domain/gates.ts";
import type { HouseRules } from "../domain/house-rules.ts";
import { type QuestionKeys, toQuestion } from "../domain/question.ts";
import type { AcceptedQuestion } from "./generate.ts";

const SEED_FOLDER = new URL("../../seed/", import.meta.url);

type SeedFile = { contentHash: string; questions: unknown[] };

/** The reviewed questions for exactly this document text, or an empty list. */
export function readSeedCandidates(contentHash: string): unknown[] {
  for (const file of readdirSync(SEED_FOLDER)) {
    const seed: SeedFile = JSON.parse(readFileSync(new URL(file, SEED_FOLDER), "utf8"));
    if (seed.contentHash === contentHash) return seed.questions;
  }
  return [];
}

/**
 * Seed questions pass gates 1 to 4. A person reviewed the answers, so the seed bank
 * works without an LLM.
 */
export function loadSeedQuestions(
  contentHash: string,
  rules: HouseRules,
  bank: readonly QuestionKeys[],
): AcceptedQuestion[] {
  const duplicates = createDuplicateGate(bank);
  const accepted: AcceptedQuestion[] = [];
  for (const candidate of readSeedCandidates(contentHash)) {
    const gates = runDeterministicGates(candidate, rules.sections);
    if (!gates.ok) continue;
    const question = toQuestion(gates.candidate, gates.section);
    if (duplicates.check(question)) continue;
    duplicates.record(question);
    accepted.push({ question, section: gates.section });
  }
  return accepted;
}
