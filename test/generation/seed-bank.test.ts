import { describe, expect, test } from "vitest";
import { ANNEX_BUILDINGS, annexHouseRules, annexMarkdown } from "../../eval/sets.ts";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import { loadSeedQuestions, readSeedCandidates } from "../../src/generation/seed-bank.ts";

// The seed bank is the good set of the eval.
describe.each(ANNEX_BUILDINGS)("seed bank of %s", (building) => {
  const markdown = annexMarkdown(building);
  const rules = annexHouseRules(building);
  const candidates = readSeedCandidates(markdown);
  const accepted = loadSeedQuestions(markdown, rules, []);

  test("each question passes gates 1 to 4", () => {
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
  expect(readSeedCandidates("# Other building")).toEqual([]);
});

test.each([
  ["Windows line ends", (text: string) => text.replaceAll("\n", "\r\n")],
  ["no line end at the end of the file", (text: string) => text.trimEnd()],
  ["no line wraps", (text: string) => text.replace(/\n {2,}/g, " ")],
  [
    "other bullets and other emphasis",
    (text: string) => text.replace(/^- /gm, "* ").replaceAll("**", "__"),
  ],
])("the seed bank accepts the same rules with %s", (_, change) => {
  const load = (text: string) => loadSeedQuestions(text, parseHouseRules(text)!, []);
  const originals = ANNEX_BUILDINGS.map(annexMarkdown);
  expect(originals.map(change)).not.toEqual(originals);
  expect(originals.map((text) => load(change(text)).length)).toEqual(
    originals.map((text) => load(text).length),
  );
});
