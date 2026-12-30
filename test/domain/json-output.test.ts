import { expect, test } from "vitest";
import { z } from "zod";
import { envelopeSchema } from "../../src/domain/candidate.ts";
import { parseExactJson, parseJsonOutput } from "../../src/domain/json-output.ts";
import { cpuMs } from "../support/cpu-time.ts";

const JSON_TEXT = '{"questions": [{"prompt": "What does {this} \\"mean\\"?"}]}';
const parse = (output: string) => parseJsonOutput(output, envelopeSchema);

test.each([
  ["plain JSON", JSON_TEXT],
  ["a code fence", `\`\`\`json\n${JSON_TEXT}\n\`\`\``],
  ["text around the object", `Here is the quiz:\n${JSON_TEXT}\nEnjoy {it}!`],
  ["reasoning with braces", `<think>Use { "a": 1 } or {b?</think>${JSON_TEXT}`],
  ["reasoning without its opening tag", `{"questions": [1]} or not?</think>${JSON_TEXT}`],
  ["an echo of the shape", `Shape: {"questions": [{"prompt": <text>}]}\n${JSON_TEXT}`],
  ["the same object two times", `${JSON_TEXT}\nFinal answer:\n${JSON_TEXT}`],
])("finds the object in %s", (_, output) => {
  expect(parse(output)).toEqual({ ok: true, value: JSON.parse(JSON_TEXT) });
});

test.each([
  ["no JSON", "I cannot help with that.", "no complete JSON"],
  ["truncated JSON", JSON_TEXT.slice(0, -5), "no complete JSON"],
  ["another shape", '{"items": []}', "questions"],
  ["no questions", '{"questions": []}', "questions"],
  ["reasoning without an end", `<think>${JSON_TEXT}`, "no complete JSON"],
  [
    "two different objects",
    `${JSON_TEXT} No, better: {"questions": [1]}`,
    "different JSON objects",
  ],
  ["a correction that is truncated", `${JSON_TEXT} No, better: {"questions": [`, "stops inside"],
  ["an answer after too many braces", `${JSON_TEXT}${"{x}".repeat(60)}`, "too many braces"],
])("reports %s", (_, output, error) => {
  const result = parse(output);
  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain(error);
});

const verdict = z.object({ supported: z.array(z.int()) });

test.each([
  ["plain JSON", ' {"supported":[0,2]}\n'],
  ["a code fence", '```json\n{"supported":[0,2]}\n```'],
  ["two parts of reasoning", '<think>a</think>\n<thinking>b</thinking>{"supported":[0,2]}'],
  ["reasoning without its first tag", 'Option 0: {"supported":[0]}</think>{"supported":[0,2]}'],
  ["reasoning and a code fence", '<think>{"supported":[0]}</think>\n```{"supported":[0,2]}```'],
])("the exact parser accepts %s", (_, output) => {
  expect(parseExactJson(output, verdict)).toEqual({ ok: true, value: { supported: [0, 2] } });
});

// In each case the first object can be a draft that the model corrects after it.
test.each([
  '{"supported":[0]}\nWait, option 2 is also true. Corrected: {"supported":["0","2"]}',
  '{"supported":[0]}\nCorrected: {"supported":[0,2],}',
  `{"supported":[0]}\nCorrected: {'supported':[0,2]}`,
  '{"supported":[0]}\nCorrected: {"supported":null}',
  '{"supported":[0]}\nOption 2 is also correct.',
  '{"supported":[0]}\n{"supported":[0]}',
  'The answer is {"supported":[0]}',
  '{"draft":{"supported":[0]},"supported":[0,2',
  '```json\n{"supported":[0]}\n```\n```json\n{"supported":[0,2]}\n```',
  '{"supported":[0]}<think>Wait, option 2 is also correct.',
  '{"supported":[0]}<think>Wait, option 2 is also correct.</think>',
  '{"supported":[0]}<think>Wait.</think>{"supported":[0,2]}',
])("the exact parser rejects %j", (output) => {
  expect(parseExactJson(output, verdict).ok).toBe(false);
});

test("the exact parser rejects a key that occurs two times, at each depth", () => {
  const schema = z.object({ note: z.string(), list: z.array(z.object({ note: z.string() })) });
  const once = '{"note":"a \\"note\\": b","list":[{"note":"c"},{"note":"d"}]}';
  expect(parseExactJson(once, schema)).toMatchObject({ ok: true });
  for (const output of [
    once.replace('"list"', '"note" : "e","list"'),
    once.replace('{"note":"d"}', '{"note":"d","note":"e"}'),
    once.replace('{"note":"d"}', '{"note":"d","n\\u006fte":"e"}'),
  ]) {
    expect(parseExactJson(output, schema)).toEqual({
      ok: false,
      error: "A key occurs two times in one object",
    });
  }
});

test("a value that starts with an escaped colon is no key", () => {
  const output = String.raw`{"list":["a","\u003a b"]}`;
  expect(parseExactJson(output, z.object({ list: z.array(z.string()) }))).toEqual({
    ok: true,
    value: { list: ["a", ": b"] },
  });
});

test("the exact parser needs linear time", () => {
  const start = cpuMs();
  for (const text of ["</think>", "<think>", "<think>a</think>", '"', '"\\', "```", " "]) {
    parseExactJson(text.repeat(50_000), verdict);
  }
  expect(cpuMs() - start).toBeLessThan(1000);
});

test("the search for a duplicate key needs linear time", () => {
  const schema = z.object({ text: z.string() });
  for (const part of ['"', '"pool" ', "\\", "a\n", '":']) {
    // The output has the right shape, so the parser counts its keys.
    const value = { text: part.repeat(50_000) };
    const start = cpuMs();
    expect(parseExactJson(JSON.stringify(value), schema)).toEqual({ ok: true, value });
    expect(cpuMs() - start).toBeLessThan(500);
  }
});
