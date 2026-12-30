import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  ANNEX_BUILDINGS,
  annexHouseRules,
  annexMarkdown,
  type BadCase,
  badSet,
  contextTraps,
  ERROR_KINDS,
  pairs,
} from "../../eval/sets.ts";
import { verifierSets } from "../../eval/verifier-experiment.ts";
import { createDuplicateGate, runDeterministicGates } from "../../src/domain/gates.ts";
import { toQuestion } from "../../src/domain/question.ts";
import { seededRandom } from "../../src/domain/random.ts";
import { loadSeedQuestions } from "../../src/generation/seed-bank.ts";

const run = ({ building, candidate }: Pick<BadCase, "building" | "candidate">) =>
  runDeterministicGates(candidate, annexHouseRules(building).sections);

function questionOf(item: Pick<BadCase, "id" | "building" | "candidate">) {
  const gates = run(item);
  if (!gates.ok) throw new Error(`${item.id}: ${gates.reason}`);
  return toQuestion(gates.candidate, gates.section, seededRandom("test"));
}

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

  test("have one error kind each, and each kind has two cases or more", () => {
    const kinds = verifierCases.map(({ errorKind }) => errorKind);
    for (const kind of ERROR_KINDS) {
      expect(kinds.filter((item) => item === kind).length).toBeGreaterThanOrEqual(2);
    }
    expect(kinds.filter((kind) => !ERROR_KINDS.includes(kind!))).toEqual([]);
    expect(deterministicCases.filter(({ errorKind }) => errorKind !== undefined)).toEqual([]);
  });

  // A copy of another case or of a good question would count two times. Its own pair can share the prompt.
  test.each([
    // The prompt of this case is also in the seed bank, with the correct times.
    ["harbor-lofts", ["reversed-time-range"]],
    ["pine-court", []],
  ] as const)(
    "the ones of %s repeat no seed question, other pair or other hard case",
    (building, known) => {
      const seeds = loadSeedQuestions(annexMarkdown(building), annexHouseRules(building), {
        random: seededRandom("test"),
      });
      const cases = verifierCases.filter((item) => item.building === building);
      const repeated = cases.filter((badCase) => {
        const { id } = badCase;
        const others = [
          ...pairs.filter((pair) => pair.building === building && pair.pairOf !== id),
          ...cases.filter((item) => item.id !== id),
        ];
        const questions = [...seeds.map(({ question }) => question), ...others.map(questionOf)];
        return createDuplicateGate(questions).check(questionOf(badCase));
      });
      expect(repeated.map(({ id }) => id)).toEqual(known);
    },
  );
});

describe("the paired questions", () => {
  test("each hard case has one pair, except the first escaped one", () => {
    const paired = verifierCases.filter(({ id }) => id !== "between-quiet-hours");
    expect(pairs.map(({ pairOf }) => pairOf).toSorted()).toEqual(
      paired.map(({ id }) => id).toSorted(),
    );
    expect(verifierSets.pairs).toHaveLength(36 + 35);
  });

  test.each(ANNEX_BUILDINGS)("the ones of %s pass gates 1 to 4", (building) => {
    const duplicates = createDuplicateGate([]);
    for (const pair of pairs.filter((item) => item.building === building)) {
      const question = questionOf(pair);
      expect([pair.id, duplicates.check(question)]).toEqual([pair.id, null]);
      duplicates.record(question);
    }
  });
});

test("each case has its own ID", () => {
  const ids = [...badSet, ...contextTraps, ...pairs].map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toHaveLength(56 + 35);
});

const origins = [...badSet, ...contextTraps, ...pairs].map(({ origin }) => origin);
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
  expect(paired).toHaveLength(35);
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
    `They stop ${deterministicCases.length} of the ${badSet.length + contextTraps.length} cases`,
    `\\| ${verifierSets.pairs.length} per model +\\|`,
    `\\| \`synthetic\` .*\\| ${origins.filter((origin) => origin === "synthetic").length} +\\|`,
    `\\| \`escaped\` .*\\| ${origins.filter((origin) => origin === "escaped").length} +\\|`,
    `\\| ${6 + 3 * perRun} per model: 6 \\+ 3 × ${perRun} +\\|`,
    `\\| ${6 + perRun} per model: 6 \\+ ${perRun} +\\|`,
    `\\| ${3 * perRun} per model: 3 × ${perRun} +\\|`,
    `\\| ${2 * 3 * perRun}: 2 × ${3 * perRun} +\\|`,
    `\\| ${2 * verifierSets.pairs.length}: 2 × ${verifierSets.pairs.length} +\\|`,
    `on the ${verifierCases.length} hard cases, the ${pairs.length} pairs and the ${seedCases.length} seed`,
    `has only ${verifierCases.length} hard cases`,
    ...ERROR_KINDS.map((kind) => {
      const count = verifierCases.filter(({ errorKind }) => errorKind === kind).length;
      return `\\| \`${kind}\` .*\\| ${count} +\\|`;
    }),
  ]) {
    expect(readme).toMatch(new RegExp(pattern));
  }
});

test("only the wrong questions of the two labeled pipeline runs are not synthetic", () => {
  const real = [...badSet, ...contextTraps, ...pairs].filter(
    ({ origin }) => origin !== "synthetic",
  );
  expect(real.map(({ id, origin }) => [id, origin])).toEqual([
    ["between-quiet-hours", "escaped"],
    ["taller-than-a-higher-limit", "escaped"],
    ["under-a-lower-age", "escaped"],
    ["late-check-out-without-the-next-arrival", "escaped"],
  ]);
});
