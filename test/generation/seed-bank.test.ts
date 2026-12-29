import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, onTestFinished, test } from "vitest";
import { ANNEX_BUILDINGS, annexHouseRules, annexMarkdown } from "../../eval/sets.ts";
import { sha256 } from "../../src/domain/hash.ts";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import { seededRandom } from "../../src/domain/random.ts";
import { loadSeedQuestions, readSeedCandidates } from "../../src/generation/seed-bank.ts";

// The seed bank is the good set of the eval.
describe.each(ANNEX_BUILDINGS)("seed bank of %s", (building) => {
  const markdown = annexMarkdown(building);
  const rules = annexHouseRules(building);
  const candidates = readSeedCandidates(markdown);
  const accepted = loadSeedQuestions(markdown, rules, { random: seededRandom("test") });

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
  const load = (text: string) =>
    loadSeedQuestions(text, parseHouseRules(text)!, { random: seededRandom("test") });
  const originals = ANNEX_BUILDINGS.map(annexMarkdown);
  expect(originals.map(change)).not.toEqual(originals);
  expect(originals.map((text) => load(change(text)).length)).toEqual(
    originals.map((text) => load(text).length),
  );
});

test("another file in the seed folder does not stop the lookup", () => {
  const folder = mkdtempSync(join(tmpdir(), "seed-"));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  writeFileSync(join(folder, ".DS_Store"), "\0\0Bud1");
  const url = pathToFileURL(`${folder}/`);
  expect(readSeedCandidates("# Oak House", url)).toEqual([]);
  const seed = { textHash: sha256("# oak house"), questions: [{ prompt: "?" }] };
  writeFileSync(join(folder, "oak-house.json"), JSON.stringify(seed));
  expect(readSeedCandidates("# Oak House", url)).toEqual([{ prompt: "?" }]);
});
