import { expect, test } from "vitest";
import { toLine } from "../../src/domain/text.ts";

test.each([
  ["a\n\u001b[31m b\u202e", 20, "a [31m b"],
  ["12345", 5, "12345"],
  ["123456", 5, "12345…"],
  // The emoji has two code units.
  ["1234😀6", 5, "1234…"],
  ["123😀67", 5, "123😀…"],
])("the line of %j with the limit %i is %j", (text, limit, line) => {
  expect(toLine(text, limit)).toBe(line);
});
