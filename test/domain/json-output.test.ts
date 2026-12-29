import { expect, test } from "vitest";
import { envelopeSchema } from "../../src/domain/candidate.ts";
import { parseJsonOutput } from "../../src/domain/json-output.ts";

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
