import { expect, test } from "vitest";
import { ANNEX_BUILDINGS, annexMarkdown } from "../../eval/sets.ts";
import { audienceMessages } from "../../src/audience-suggestions/prompt.ts";
import { parseJsonOutput } from "../../src/domain/json-output.ts";
import { normalizeText } from "../../src/domain/text.ts";
import { AUDIENCES } from "../../src/rule-updates/contract.ts";
import { z } from "zod";

const messages = audienceMessages([{ section: "Neutral", text: "Neutral." }]);
const system = messages[0]!.content;

/** Each group of 4 words in a row. */
function phrases(text: string): string[] {
  const words = normalizeText(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.slice(3).map((_, index) => words.slice(index, index + 4).join(" "));
}

// With a labeled rule in the prompt, the eval would measure the memory of the model.
test("the prompt repeats no text of the annex files", () => {
  const known = new Set(ANNEX_BUILDINGS.map(annexMarkdown).flatMap(phrases));
  const used = messages.flatMap(({ content }) => phrases(content));
  expect(used.filter((phrase) => known.has(phrase))).toEqual([]);
});

test("the prompt says what each label means and has no valid JSON", () => {
  for (const audience of AUDIENCES) expect(system).toContain(`\n- ${audience}: `);
  expect(parseJsonOutput(system, z.unknown()).ok).toBe(false);
});

// Only the live eval can measure a rule. This test only stops an edit that removes one by accident.
test("the prompt has the three hard cases", () => {
  expect(system).toContain("A rule that only names a place is for everyone.");
  expect(system).toContain("A rule that forbids a thing in the complete building is for everyone");
  expect(system).toContain("A rule about the number of people in a unit is for everyone");
});
