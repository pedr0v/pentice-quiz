import { expect, test } from "vitest";
import { ANNEX_BUILDINGS, annexMarkdown, badSet, contextTraps, pairs } from "../../eval/sets.ts";
import { normalizeText } from "../../src/domain/text.ts";
import { generatorMessages, verifierMessages } from "../../src/generation/prompts.ts";

/** Each group of 4 words in a row. */
function phrases(text: string): string[] {
  const words = normalizeText(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.slice(3).map((_, index) => words.slice(index, index + 4).join(" "));
}

// With a labeled case in a prompt, the eval would measure the memory of the model.
test.each([
  ["generator", generatorMessages({ passages: [], questionsPerPassage: 2 })],
  ["verifier", verifierMessages({ name: "", text: "" }, "", [])],
])("the rules of the %s repeat no labeled case and no annex text", (_, [system]) => {
  // A schema case has a wrong shape, such as the option "All of the above", and no model answers it.
  const cases = [...badSet.filter(({ gate }) => gate !== "schema"), ...contextTraps, ...pairs];
  const texts = [
    ...cases.map(({ candidate }) => JSON.stringify(candidate)),
    ...ANNEX_BUILDINGS.map(annexMarkdown),
  ];
  const known = new Set(texts.flatMap(phrases));
  expect(phrases(system!.content).filter((phrase) => known.has(phrase))).toEqual([]);
});
