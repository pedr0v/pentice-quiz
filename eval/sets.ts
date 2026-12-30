import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Gate } from "../src/domain/gates.ts";
import { type HouseRules, parseHouseRules } from "../src/domain/house-rules.ts";

export const ANNEX_BUILDINGS = ["harbor-lofts", "pine-court"] as const;
export type AnnexBuilding = (typeof ANNEX_BUILDINGS)[number];

/**
 * Where a case comes from. `generated` and `escaped` are real questions of a labeled pipeline run.
 * All five gates accepted an `escaped` one.
 */
export type Origin = "synthetic" | "seed" | "generated" | "escaped";

/** What is wrong in a case that only the verifier can reject. The report has a catch rate for each kind. */
export const ERROR_KINDS = [
  "false_premise", // The question assumes a thing that the building does not have.
  "opposite_rule", // The stored answer is the opposite of the quote.
  "wrong_value", // The value has another order, unit or rank.
  "missed_exception", // Another sentence of the section has an exception for this case.
  "scope_word", // A word such as "every", "before" or "between" has another meaning.
  "dropped_condition", // The answer omits a condition of the rule.
  "moved_rule", // The rule is for another place, person or object.
  "permission", // A permission, an obligation or a prohibition is in place of another one.
  "missing_option", // The stored answer omits a correct option.
  "extra_option", // The stored answer has one option too many.
  "other_question", // The stored answer is true, but it does not answer the question.
  "merged_rules", // The stored answer combines two rules.
] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

/** A wrong question, with the gate that must reject it. */
export type BadCase = {
  id: string;
  building: AnnexBuilding;
  origin: Origin;
  gate: Gate;
  /** Each case for the verifier has one. */
  errorKind?: ErrorKind;
  note: string;
  /** The gate of the eval fails if the verifier accepts this case. */
  critical?: boolean;
  candidate: unknown;
};

/** The nearest correct question on the same rule as the bad case with the ID `pairOf`. */
export type PairedCase = Omit<BadCase, "gate" | "errorKind" | "critical"> & { pairOf: string };

const read = (path: string) => readFileSync(join(import.meta.dirname, path), "utf8");

export function annexMarkdown(building: AnnexBuilding): string {
  return read(`../house-rules/house-rules-${building}.md`);
}

export function annexHouseRules(building: AnnexBuilding): HouseRules {
  return parseHouseRules(annexMarkdown(building))!;
}

export const annexSectionCount = ANNEX_BUILDINGS.flatMap(
  (building) => annexHouseRules(building).sections,
).length;

/** Wrong questions for gates 1, 2, 3 and 5. */
export const badSet: BadCase[] = JSON.parse(read("./bad-set.json"));

/** Wrong questions that need the context around the quote. Only the verifier can reject them. */
export const contextTraps: BadCase[] = JSON.parse(read("./context-traps.json"));

/** One correct question for each synthetic case that only the verifier can reject. The note says why. */
export const pairs: PairedCase[] = JSON.parse(read("./pairs.json"));
