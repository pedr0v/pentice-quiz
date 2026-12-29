import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Gate } from "../src/domain/gates.ts";
import { type HouseRules, parseHouseRules } from "../src/domain/house-rules.ts";

export const ANNEX_BUILDINGS = ["harbor-lofts", "pine-court"] as const;
export type AnnexBuilding = (typeof ANNEX_BUILDINGS)[number];

/** A wrong question, with the gate that must reject it. */
export type BadCase = {
  id: string;
  building: AnnexBuilding;
  gate: Gate;
  note: string;
  candidate: unknown;
};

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

/** Hand-written wrong questions for gates 1, 2, 3 and 5. */
export const badSet: BadCase[] = JSON.parse(read("./bad-set.json"));

/** Wrong questions that need the context around the quote. Only the verifier can reject them. */
export const contextTraps: BadCase[] = JSON.parse(read("./context-traps.json"));
