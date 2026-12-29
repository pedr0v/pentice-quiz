import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  ANNEX_BUILDINGS,
  annexHouseRules,
  type BadCase,
  badSet,
  contextTraps,
  pairs,
} from "../../eval/sets.ts";
import { verifierSets } from "../../eval/verifier-experiment.ts";
import { createDuplicateGate, runDeterministicGates } from "../../src/domain/gates.ts";
import { toQuestion } from "../../src/domain/question.ts";
import { seededRandom } from "../../src/domain/random.ts";

const run = ({ building, candidate }: Pick<BadCase, "building" | "candidate">) =>
  runDeterministicGates(candidate, annexHouseRules(building).sections);

const deterministicCases = badSet.filter(({ gate }) => gate !== "verifier");
const verifierCases = [...badSet.filter(({ gate }) => gate === "verifier"), ...contextTraps];

describe("bad set", () => {
  test.each(deterministicCases)("the $gate gate rejects $id", (badCase) => {
    expect(run(badCase)).toMatchObject({ ok: false, gate: badCase.gate });
  });

  test("the set covers each deterministic gate on both buildings", () => {
    const covered = new Set(deterministicCases.map(({ gate, building }) => `${gate} ${building}`));
    expect(covered.size).toBe(3 * 2);
  });
});

// This test documents the limit of the deterministic gates. The live eval measures the verifier.
describe("cases that need the verifier", () => {
  test.each(verifierCases)("gates 1 to 3 do not detect $id", (badCase) => {
    expect(badCase.gate).toBe("verifier");
    expect(run(badCase)).toMatchObject({ ok: true });
  });
});

describe("the paired questions", () => {
  test("each hard case has one pair", () => {
    expect(pairs.map(({ pairOf }) => pairOf).toSorted()).toEqual(
      verifierCases.map(({ id }) => id).toSorted(),
    );
  });

  test.each(ANNEX_BUILDINGS)("the ones of %s pass gates 1 to 4", (building) => {
    const duplicates = createDuplicateGate([]);
    for (const pair of pairs.filter((item) => item.building === building)) {
      const gates = run(pair);
      if (!gates.ok) throw new Error(`${pair.id}: ${gates.reason}`);
      const question = toQuestion(gates.candidate, gates.section, seededRandom("test"));
      expect([pair.id, duplicates.check(question)]).toEqual([pair.id, null]);
      duplicates.record(question);
    }
  });
});

const seedCases = verifierSets.complete.filter(({ input }) => input.origin === "seed");

test("no seed question of the verifier experiment repeats a paired question", () => {
  const ids = seedCases.map(({ input }) => input.id);
  expect(ids).not.toContain("harbor-lofts: What are the quiet hours?");
  expect(ids).not.toContain("harbor-lofts: Which of these must you not use during a fire alarm?");
  expect(ids).not.toContain("harbor-lofts: Where do glass and cardboard go?");
  // Another building has another rule.
  expect(ids).toContain("pine-court: What are the quiet hours?");
  const paired = verifierSets.complete.filter(({ input }) => input.pairOf !== undefined);
  const facts = new Set(paired.map(({ input }) => input.question.factKey));
  expect(paired).toHaveLength(12);
  expect(seedCases.filter(({ input }) => facts.has(input.question.factKey))).toEqual([]);
});

test("the README has the counts of the code", () => {
  const readme = readFileSync(join(import.meta.dirname, "../../README.md"), "utf8");
  const perRun = verifierSets.complete.length;
  for (const pattern of [
    `\\| Bad set +\\|.*\\| ${badSet.length + contextTraps.length} +\\|`,
    `\\| Hard cases +\\|.*\\| ${verifierCases.length} +\\|`,
    `\\| Paired questions +\\|.*\\| ${pairs.length} +\\|`,
    `\\| Seed questions +\\|.*\\| ${seedCases.length} +\\|`,
    `the ${seedCases.length} seed questions`,
    `\\| ${6 + 3 * perRun} per model: 6 \\+ 3 × ${perRun} +\\|`,
    `\\| ${6 + perRun} per model: 6 \\+ ${perRun} +\\|`,
    `\\| ${3 * perRun} per model: 3 × ${perRun} +\\|`,
    `\\| ${2 * 3 * perRun}: 2 × ${3 * perRun} +\\|`,
  ]) {
    expect(readme).toMatch(new RegExp(pattern));
  }
});

test("each hand-written case says that it is synthetic", () => {
  const origins = [...badSet, ...contextTraps, ...pairs].map(({ origin }) => origin);
  expect(origins).toHaveLength(32 + 12);
  expect(new Set(origins)).toEqual(new Set(["synthetic"]));
});
