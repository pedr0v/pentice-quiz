import { describe, expect, test } from "vitest";
import { groundQuotes } from "../../src/domain/gates.ts";
import { findPassage, splitPassages } from "../../src/domain/passages.ts";

const FORBIDDEN =
  "Be kind. The following are **not allowed**:\n\n- Pets\n- Smoking. It costs $300.\n";

describe("a list with an introduction line", () => {
  test("each bullet includes its introduction, and the introduction is not a passage", () => {
    expect(splitPassages(FORBIDDEN)).toEqual([
      "Be kind.",
      "The following are not allowed: Pets",
      "The following are not allowed: Smoking. It costs $300.",
    ]);
  });

  test("a nested list includes both introductions, and the next bullet only the first one", () => {
    const text = "Not allowed:\n- In the pool:\n  - Glass\n  - Dogs\n- Parties\n\nThe gym is open.";
    expect(splitPassages(text)).toEqual([
      "Not allowed: In the pool: Glass",
      "Not allowed: In the pool: Dogs",
      "Not allowed: Parties",
      "The gym is open.",
    ]);
  });

  test("a line with a colon and no list stays a passage", () => {
    expect(splitPassages("Call this number:\n\nThe desk is open.\n- Pets are welcome.")).toEqual([
      "Call this number:",
      "The desk is open.",
      "Pets are welcome.",
    ]);
  });

  test.each([
    ["It costs $300", "The following are not allowed: Smoking. It costs $300."],
    ["not allowed: Pets", "The following are not allowed: Pets"],
    // A list with the introduction before each bullet, as the generator receives it by risk
    [
      "The following are not allowed: Smoking.",
      "The following are not allowed: Smoking. It costs $300.",
    ],
    ["The following are not allowed", "The following are not allowed:"],
    [
      "Pets - Smoking",
      "The following are not allowed: Pets The following are not allowed: Smoking. It costs $300.",
    ],
  ])("the quote %j gives the rule with its negation", (quote, passage) => {
    expect(findPassage(FORBIDDEN, quote.replace(" - ", "\n- "))).toBe(passage);
  });

  test("a stored passage is still found, so the carry-over accepts it", () => {
    const section = { name: "Rules", order: 0, text: FORBIDDEN };
    const first = groundQuotes(["Smoking. It costs $300."], section);
    expect(first.ok && groundQuotes(first.passages, section)).toEqual(first);
  });
});

describe("a subheading in the section", () => {
  const text =
    "Open each day.\n### Pool exceptions\nThe pool is closed on Mondays.\n- Bring a towel.";

  test("it is not a rule and not a part of the next sentence", () => {
    expect(splitPassages(text)).toEqual([
      "Open each day.",
      "The pool is closed on Mondays.",
      "Bring a towel.",
    ]);
  });

  test.each([
    ["pool is closed on Mondays", "The pool is closed on Mondays."],
    ["### Pool exceptions\nThe pool is closed", "Pool exceptions The pool is closed on Mondays."],
    ["Pool exceptions The pool is closed", "Pool exceptions The pool is closed on Mondays."],
  ])("the quote %j gives %j", (quote, passage) => {
    expect(findPassage(text, quote)).toBe(passage);
    // A stored passage must pass the same gate in the next version.
    expect(findPassage(text, passage)).toBe(passage);
  });
});
