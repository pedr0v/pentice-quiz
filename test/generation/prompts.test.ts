import { expect, test } from "vitest";
import { ANNEX_BUILDINGS, annexMarkdown, badSet, contextTraps, pairs } from "../../eval/sets.ts";
import { normalizeText } from "../../src/domain/text.ts";
import { generatorMessages, verifierMessages } from "../../src/generation/prompts.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { askWithFallback } from "../../src/llm/ask.ts";
import { fakeClient } from "../support/fake-llm.ts";

/** Each group of 4 words in a row. */
function phrases(text: string): string[] {
  const words = normalizeText(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.slice(3).map((_, index) => words.slice(index, index + 4).join(" "));
}

// The section and the question are neutral, so each other word is a part of the prompt.
const generator = generatorMessages({
  passages: [{ section: "Neutral", text: "Neutral.", avoid: ["Neutral?"] }],
  questionsPerPassage: 2,
});
const verifier = verifierMessages({ name: "Neutral", text: "Neutral." }, "Neutral?", ["Neutral"]);

/** The messages of the repair request, which the client adds after an output with a wrong shape. */
async function repair() {
  const client = fakeClient(() => "Neutral");
  await askWithFallback({
    client,
    models: ["google:model"],
    timeoutMs: 1000,
    purpose: "verify",
    messages: [],
    parse: () => ({ ok: false, error: "Neutral" }),
  });
  return client.requests.at(-1)!.messages;
}

// With a labeled case in a prompt, the eval would measure the memory of the model.
test.each([
  ["generator", async () => generator],
  ["verifier", async () => verifier],
  ["repair request", repair],
])("the messages of the %s repeat no labeled case and no annex text", async (_, read) => {
  // A schema case has a wrong shape, such as the option "All of the above", and no model answers it.
  const cases = [...badSet.filter(({ gate }) => gate !== "schema"), ...contextTraps, ...pairs];
  const annexes = ANNEX_BUILDINGS.map(annexMarkdown);
  const candidates = [
    ...cases.map(({ candidate }) => candidate),
    ...annexes.flatMap((markdown) => readSeedCandidates(markdown)),
  ];
  const known = new Set(
    [...annexes, ...candidates.map((item) => JSON.stringify(item))].flatMap(phrases),
  );
  const messages = await read();
  expect(messages).toHaveLength(2);
  const used = messages.flatMap(({ content }) => phrases(content));
  expect(used.filter((phrase) => known.has(phrase))).toEqual([]);
});

// Only the live eval can measure a rule. This test only stops an edit that removes one by accident.
test("the prompts keep the rules that came from the reviews of real questions", () => {
  const [generatorRules, verifierRules] = [generator[0]!.content, verifier[0]!.content];
  expect(verifierRules).toContain("only if it answers the question that was asked");
  expect(verifierRules).toContain("Read words of time and scope literally");
  for (const rules of [generatorRules, verifierRules]) {
    expect(rules).toContain("If the question asks for a value,");
    expect(rules).toContain("If the question asks for rules or for true statements,");
    expect(rules).toContain(
      "gives only one value, such as the days, a time, a period, a price or a place, can",
    );
  }
});

test("the verifier writes its evidence before its decision", () => {
  const shape = verifier[0]!.content.split("\n").at(-1)!;
  const keys = [...shape.matchAll(/"(\w+)":/g)].map(([, key]) => key);
  expect(keys).toEqual(["options", "index", "quotes", "problem", "correct"]);
});
