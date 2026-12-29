import { describe, expect, test } from "vitest";
import { ANNEX_BUILDINGS, annexHouseRules, annexMarkdown } from "../../eval/sets.ts";
import { sha256 } from "../../src/domain/hash.ts";
import { loadSeedQuestions, readSeedCandidates } from "../../src/generation/seed-bank.ts";

// The seed bank is the good set of the eval.
describe.each(ANNEX_BUILDINGS)("seed bank of %s", (building) => {
  const contentHash = sha256(annexMarkdown(building));
  const rules = annexHouseRules(building);
  const candidates = readSeedCandidates(contentHash);
  const accepted = loadSeedQuestions(contentHash, rules, []);

  test("each question passes gates 1, 2, 3 and 5", () => {
    expect(accepted.map(({ question }) => question.prompt)).toEqual(
      candidates.map((candidate) => (candidate as { prompt: string }).prompt),
    );
  });

  test("the bank has at least 14 questions and 4 multiple-answer questions", () => {
    expect(accepted.length).toBeGreaterThanOrEqual(14);
    const multiple = accepted.filter(({ question }) => question.correctOptionIds.length > 1);
    expect(multiple.length).toBeGreaterThanOrEqual(4);
  });

  test("the bank covers all sections", () => {
    const covered = new Set(accepted.map(({ section }) => section.name));
    expect([...covered]).toEqual(rules.sections.map(({ name }) => name));
  });
});

test("a document with another text has no seed bank", () => {
  expect(readSeedCandidates(sha256("# Other building"))).toEqual([]);
});
