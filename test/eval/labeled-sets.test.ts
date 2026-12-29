import { describe, expect, test } from "vitest";
import {
  ANNEX_BUILDINGS,
  annexHouseRules,
  type BadCase,
  badSet,
  contextTraps,
  pairs,
} from "../../eval/sets.ts";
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

test("each hand-written case says that it is synthetic", () => {
  const origins = [...badSet, ...contextTraps, ...pairs].map(({ origin }) => origin);
  expect(origins).toHaveLength(32 + 12);
  expect(new Set(origins)).toEqual(new Set(["synthetic"]));
});
