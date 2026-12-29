import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ANNEX_BUILDINGS, annexHouseRules } from "../../eval/sets.ts";
import { groundQuotes } from "../../src/domain/gates.ts";
import {
  findLimitProblem,
  findRules,
  normalizeQuote,
  passageText,
  splitPassages,
  splitSegments,
} from "../../src/domain/passages.ts";

const FORBIDDEN =
  "Be kind. The following are **not allowed**:\n\n- Pets\n- Smoking. It costs $300.\n";

const rulesOf = (text: string) => splitPassages(text).map(passageText);
const findPassage = (text: string, quote: string) =>
  findRules(splitSegments(text), normalizeQuote(quote))?.map(passageText).join(" ") ?? null;

describe("a list with an introduction line", () => {
  test("each bullet includes its introduction, and the introduction is not a passage", () => {
    expect(rulesOf(FORBIDDEN)).toEqual([
      "Be kind.",
      "The following are not allowed: Pets",
      "The following are not allowed: Smoking. It costs $300.",
    ]);
  });

  test("a nested list includes both introductions, and the next bullet only the first one", () => {
    const text = "Not allowed:\n- In the pool:\n  - Glass\n  - Dogs\n- Parties\n\nThe gym is open.";
    expect(rulesOf(text)).toEqual([
      "Not allowed: In the pool: Glass",
      "Not allowed: In the pool: Dogs",
      "Not allowed: Parties",
      "The gym is open.",
    ]);
  });

  test("a line with a colon and no list stays a passage", () => {
    expect(rulesOf("Call this number:\n\nThe desk is open.\n- Pets are welcome.")).toEqual([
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

  test("a quote inside a word of the introduction is not in the text", () => {
    expect(findPassage("Not allowed on the balcony:\n- Pets", "ony: Pets")).toBeNull();
    expect(findPassage("Not allowed on the balcony:\n- Pets", "balcony: Pet")).toBeNull();
    expect(findPassage("It ends at 11:\n- 00 is the code", "11: 00 is")).toBe(
      "It ends at 11: 00 is the code",
    );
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
    expect(rulesOf(text)).toEqual([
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

test("a document of 200 KB with one long introduction needs less than 5 s and 100 MB", () => {
  const script = join(import.meta.dirname, "../support/long-list.ts");
  const start = performance.now();
  const child = spawnSync(process.execPath, ["--max-old-space-size=100", script], {
    encoding: "utf8",
    timeout: 5000,
  });
  expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({
    kilobytes: 194,
    missing: "grounding",
    tooLong: "grounding", // The rule has 100 KB, and a quote refers to 4000 characters or fewer.
    targets: 1, // All bullets are equal, so they are one target.
  });
  expect(performance.now() - start).toBeLessThan(5000);
});

describe("the limits of a document", () => {
  const problemOf = (text: string) => findLimitProblem([{ name: "Rules", order: 0, text }]);
  const introduction = (length: number) => `${"x".repeat(length - 1)}:`;

  test("a section has 500 rules or fewer", () => {
    expect(problemOf("- Pets\n".repeat(500))).toBeNull();
    expect(problemOf("- Pets\n".repeat(501))).toBe('The section "Rules" has more than 500 rules.');
    // The introduction of a list and a subheading are no rules.
    const list = (bullets: number) => `### Animals\n\nNot allowed:\n${"- Pets\n".repeat(bullets)}`;
    expect(problemOf(list(500))).toBeNull();
    expect(problemOf(list(501))).toContain("more than 500 rules");
  });

  test("a rule has 2000 characters or fewer, with all its introductions", () => {
    const problem = 'The section "Rules" has a rule with more than 2000 characters.';
    expect(problemOf("x".repeat(2000))).toBeNull();
    expect(problemOf("x".repeat(2001))).toBe(problem);
    expect(problemOf(`${introduction(1995)}\n- Pets`)).toBeNull();
    expect(problemOf(`${introduction(1996)}\n- Pets`)).toBe(problem);
    expect(problemOf(`${introduction(998)}\n- ${introduction(997)}\n  - Pets`)).toBe(problem);
    // The limit is for one rule, not for a paragraph.
    expect(problemOf("No pets. ".repeat(400))).toBeNull();
  });

  test("the limits apply to the stored and to the normalized text", () => {
    const problem = "a rule with more than 2000 characters";
    // NFKC makes 18 characters from U+FDFA, and an asterisk from U+FF0A. The app removes this one.
    expect(problemOf("\uFDFA".repeat(111))).toBeNull();
    expect(problemOf("\uFDFA".repeat(112))).toContain(problem);
    expect(problemOf(`${"\uFDFA".repeat(111)}:\n- Pets`)).toContain(problem);
    expect(problemOf("\uFF0A".repeat(2001))).toContain(problem);
    const heading = { name: "\uFDFA".repeat(12), order: 0, text: "No pets." };
    expect(findLimitProblem([heading])).toContain("a heading with more than 200 characters");
  });

  test("a document has 100 sections or fewer, and a short heading for each", () => {
    const sections = (count: number, name = "Rules") =>
      Array.from({ length: count }, (_, order) => ({ name, order, text: "No pets." }));
    expect(findLimitProblem(sections(100, "x".repeat(200)))).toBeNull();
    expect(findLimitProblem(sections(101))).toBe("The document has more than 100 sections.");
    expect(findLimitProblem(sections(1, "x".repeat(201)))).toContain(
      "has a heading with more than 200 characters.",
    );
  });

  test("the annex files are far below the limits", () => {
    for (const building of ANNEX_BUILDINGS) {
      const { sections } = annexHouseRules(building);
      expect(findLimitProblem(sections)).toBeNull();
      const rules = sections.map(({ text }) => rulesOf(text));
      expect(sections.length).toBeLessThan(12);
      expect(Math.max(...sections.map(({ name }) => name.length))).toBeLessThan(25);
      expect(Math.max(...rules.map(({ length }) => length))).toBeLessThan(10);
      expect(Math.max(...rules.flat().map(({ length }) => length))).toBeLessThan(200);
    }
  });
});
