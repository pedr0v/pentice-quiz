import { describe, expect, test } from "vitest";
import { annexHouseRules, badSet, contextTraps } from "../../eval/sets.ts";
import { runDeterministicGates } from "../../src/domain/gates.ts";

const run = ({ building, candidate }: (typeof badSet)[number]) =>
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
