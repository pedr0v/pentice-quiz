import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ANNEX_BUILDINGS, annexHouseRules } from "../../eval/sets.ts";
import { groundQuotes, runDeterministicGates } from "../../src/domain/gates.ts";
import {
  findLimitProblem,
  findRules,
  normalizeQuote,
  passageText,
  splitPassages,
  splitSegments,
} from "../../src/domain/passages.ts";
import type { Section } from "../../src/domain/house-rules.ts";
import annexPassages from "../support/annex-passages.json" with { type: "json" };

const FORBIDDEN =
  "Be kind. The following are **not allowed**:\n\n- Pets\n- Smoking. It costs $300.\n";

const limitProblemOf = (sections: Section[], title = "Oak House") =>
  findLimitProblem({ title, sections });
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
  const child = spawnSync(process.execPath, ["--max-old-space-size=100", script], {
    encoding: "utf8",
    timeout: 60_000, // Stops only a script that hangs.
  });
  expect(child.status).toBe(0);
  const { milliseconds, ...result } = JSON.parse(child.stdout);
  expect(result).toEqual({
    kilobytes: 194,
    missing: "grounding",
    tooLong: "grounding", // The rule has 100 KB, and a quote refers to 4000 characters or fewer.
    targets: 1, // All bullets are equal, so they are one target.
  });
  expect(milliseconds).toBeLessThan(5000);
});

describe("a table", () => {
  const text =
    "Some things cost money.\n| Item | Fee |\n| --- | :-: |\n| Lost key | $20 |\n| Late check-out | $35 |\n\n- Pets are welcome.";
  const lateCheckOut = "| Item | Fee | | Late check-out | $35 |";

  test("each row is one rule with its header row, and the line below the header is no rule", () => {
    expect(rulesOf(text)).toEqual([
      "Some things cost money.",
      "| Item | Fee | | Lost key | $20 |",
      lateCheckOut,
      "Pets are welcome.",
    ]);
  });

  test.each([
    ["Late check-out | $35", lateCheckOut],
    ["| Late check-out | $35 |", lateCheckOut],
    ["| Item | Fee |\n| --- | :-: |\n| Lost key | $20 |", "| Item | Fee | | Lost key | $20 |"],
    ["| Item | Fee |", "| Item | Fee |"],
    [lateCheckOut, lateCheckOut], // A stored passage must pass the same gate in the next version.
  ])("the quote %j gives %j", (quote, passage) => {
    expect(findPassage(text, quote)).toBe(passage);
  });

  test("ends at a line without a cell or at a list, and a line of dashes makes no table", () => {
    expect(rulesOf("| A | B |\n|---|---|\n| 1 | 2 |\nNo pets.\n- No | smoking.")).toEqual([
      "| A | B | | 1 | 2 |",
      "No pets.",
      "No | smoking.",
    ]);
    expect(rulesOf("No pets.\n---\nNo smoking.")).toEqual(["No pets. --- No smoking."]);
  });
});

describe("a table with an introduction", () => {
  const TABLE = "| Item | Reason |\n|---|---|\n| Charcoal grill | Fire |\n| Bike | Space |";
  const rows = (introduction: string) => [
    `${introduction}| Item | Reason | | Charcoal grill | Fire |`,
    `${introduction}| Item | Reason | | Bike | Space |`,
  ];
  const BALCONY = "The following items are not allowed on the balcony:";
  const CASH = "Fees that you must not pay in cash:";
  const indented = TABLE.replace(/^/gm, "  ");

  test.each([
    ["directly below it", `Be kind. ${BALCONY}\n${TABLE}`, ["Be kind.", ...rows(`${BALCONY} `)]],
    ["below an empty line", `${BALCONY}\n\n${TABLE}`, rows(`${BALCONY} `)],
    ["in a list item", `- ${CASH}\n${indented}\n- Tips`, [...rows(`${CASH} `), "Tips"]],
    ["in a list item, not indented", `- ${CASH}\n${TABLE}\n- Tips`, [...rows(`${CASH} `), "Tips"]],
    [
      "in a list item, below an empty line",
      `- ${CASH}\n\n${indented}\n- Tips`,
      [...rows(`${CASH} `), "Tips"],
    ],
    [
      "in a list with an introduction, below an empty line",
      `Not allowed:\n- Pets\n\n${indented}\n- Parties`,
      ["Not allowed: Pets", ...rows("Not allowed: "), "Not allowed: Parties"],
    ],
    [
      "in a list with an introduction",
      `Not allowed:\n- Pets\n${indented}\n- In the pool:\n${indented}\n- Parties`,
      [
        "Not allowed: Pets",
        ...rows("Not allowed: "),
        ...rows("Not allowed: In the pool: "),
        "Not allowed: Parties",
      ],
    ],
  ])("%s has it in each row", (_, text, rules) => {
    expect(rulesOf(text)).toEqual(rules);
    // A stored passage must pass the same gate in the next version.
    for (const rule of rules) expect(findPassage(text, rule)).toBe(rule);
  });

  test.each([
    ["no introduction", `Be kind.\n${TABLE}`, ["Be kind.", ...rows("")]],
    [
      "a complete list above it",
      `Not allowed:\n- Pets\n\n${TABLE}`,
      ["Not allowed: Pets", ...rows("")],
    ],
  ])("with %s stays the same", (_, text, rules) => {
    expect(rulesOf(text)).toEqual(rules);
  });

  test("ends at a heading with a pipe character", () => {
    const text = `${TABLE}\n### Pets | Dogs\nCats | dogs stay out.`;
    expect(rulesOf(text)).toEqual([...rows(""), "Cats | dogs stay out."]);
  });

  test("ends the introduction, as a paragraph does", () => {
    const [last] = rulesOf(`${BALCONY}\n${TABLE}\n\n- Pets are welcome.`).slice(-1);
    expect(last).toBe("Pets are welcome.");
  });

  test("the introduction is in the stored quote, and gate 3 reads its numbers", () => {
    const text = `These items cost $90 on the balcony:\n\n${TABLE}`;
    const candidate = {
      section: "Rules",
      prompt: "What does a charcoal grill cost?",
      options: ["$90", "$10", "$20", "$30"],
      correct: [0],
      quotes: ["Charcoal grill | Fire"],
    };
    expect(runDeterministicGates(candidate, [{ name: "Rules", order: 0, text }])).toMatchObject({
      ok: true,
      candidate: { quotes: rows("These items cost $90 on the balcony: ").slice(0, 1) },
    });
  });
});

describe("a text with a sentence above the limit", () => {
  const long = `The list has ${"one more word\n".repeat(200)}at its end.`;

  test("keeps its other sentences complete, and the long one rejects the document", () => {
    const text = `Pets are never\nallowed in the pool area. ${long} No\nsmoking.`;
    const rule = "Pets are never allowed in the pool area.";
    expect(rulesOf(text)).toEqual([rule, long.replaceAll("\n", " "), "No smoking."]);
    expect(findPassage(text, "allowed in the pool area.")).toBe(rule);
    const problem = 'The section "Rules" has a rule with more than 2000 characters.';
    for (const document of [text, long, `- ${long}`, `Not allowed:\n- ${long}`]) {
      expect(limitProblemOf([{ name: "Rules", order: 0, text: document }])).toBe(problem);
    }
  });

  test("divides only the lines of a code block, and not the text around it", () => {
    const code = "door 5 opens with 10\n".repeat(150);
    const text = `Pets are never\nallowed. The codes are:\n~~~text\n${code}~~~\nThey never\nchange.`;
    expect(limitProblemOf([{ name: "Rules", order: 0, text }])).toBeNull();
    expect([...new Set(rulesOf(text))]).toEqual([
      "Pets are never allowed.",
      "The codes are: door 5 opens with 10",
      "They never change.",
    ]);
    // The marks of the other kind do not end the block.
    const mixed = `\`\`\`\n${code}~~~\n${code}\`\`\`\nPets are never\nallowed.`;
    expect(rulesOf(mixed).at(-1)).toBe("Pets are never allowed.");
  });

  test("a line of a long code block divides at its sentence ends", () => {
    const code = "Open the door. Close the door.\n".repeat(100);
    expect([...new Set(rulesOf(`\`\`\`\n${code}\`\`\``))]).toEqual([
      "Open the door.",
      "Close the door.",
    ]);
  });

  test("the limit also counts the normalized characters of a code block", () => {
    // The normalization makes 18 characters from each of these.
    const line = "\uFDFA".repeat(12);
    const code = Array.from({ length: 10 }, () => line).join("\n");
    expect(rulesOf(`\`\`\`\n${code}\n\`\`\``)).toEqual(Array.from({ length: 10 }, () => line));
  });

  test("a long list without sentence ends has one rule for each item", () => {
    const list = Array.from({ length: 200 }, (_, index) => `- key ${index} of the\n  front desk`);
    expect(rulesOf(list.join("\n"))).toEqual(
      list.map((_, index) => `key ${index} of the front desk`),
    );
  });
});

test("the marks • and a) start a rule, as - does", () => {
  expect(rulesOf("Not allowed:\n• Pets\n•Smoking\n  • In the pool")).toEqual([
    "Not allowed: Pets",
    "Not allowed: Smoking",
    "Not allowed: In the pool",
  ]);
  expect(rulesOf("a) No pets.\nb) No smoking.\nC. No parties.")).toEqual([
    "a) No pets.",
    "b) No smoking.",
    "C. No parties.",
  ]);
  // A time at the start of a line is no list mark.
  expect(rulesOf("It opens at 9\na.m. each day.")).toEqual(["It opens at 9 a.m. each day."]);
});

describe("the rules of a document from a word processor", () => {
  const lines = (count: number, line: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => line(index)).join("\n");
  test.each([
    [
      "a fee table of 35 rows",
      `| Item | Fee | Notes |\n|---|---|---|\n${lines(35, (index) => `| Lost item number ${index} | ${index + 10} dollars | charged to the card on file |`)}`,
      "Lost item number 30 | 40 dollars",
      "| Item | Fee | Notes | | Lost item number 30 | 40 dollars | charged to the card on file |",
    ],
    [
      "40 lines with •",
      lines(
        40,
        (index) => `• Guests must return the numbered key ${index} to the front desk before noon`,
      ),
      "return the numbered key 30 to the front desk",
      "Guests must return the numbered key 30 to the front desk before noon",
    ],
    [
      "a code block of 50 lines",
      `\`\`\`\n${lines(50, (index) => `door ${index} opens with the code ${index + 1000} and closes itself`)}\n\`\`\``,
      "door 30 opens with the code 1030",
      "door 30 opens with the code 1030 and closes itself",
    ],
    [
      "40 lines with a letter mark",
      lines(
        40,
        (index) =>
          `${"abcdefghij"[index % 10]}) Guests must return the numbered key ${index} to the desk`,
      ),
      "return the numbered key 30 to the desk",
      "a) Guests must return the numbered key 30 to the desk",
    ],
  ])("%s", (_, text, quote, passage) => {
    expect(text.length).toBeGreaterThan(2000);
    expect(limitProblemOf([{ name: "Rules", order: 0, text }])).toBeNull();
    expect(findPassage(text, quote)).toBe(passage);
    expect(findPassage(text, passage)).toBe(passage);
  });
});

test("the passages of the annex files stay the same", () => {
  // A change here changes the stored quotes and the fact keys of each bank.
  for (const building of ANNEX_BUILDINGS) {
    const sections = annexHouseRules(building).sections.map(({ name, text }) => ({
      name,
      segments: splitSegments(text).map((segment) => ({
        text: passageText(segment),
        isRule: !segment.isIntroduction && !segment.isHeading,
      })),
    }));
    expect(sections).toEqual(annexPassages[building]);
  }
});

describe("the limits of a document", () => {
  const problemOf = (text: string) => limitProblemOf([{ name: "Rules", order: 0, text }]);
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
    // A line end is not the end of a sentence, but a line of a code block is one rule.
    expect(problemOf(`${"x".repeat(1000)}\n${"y".repeat(1000)}`)).toBe(problem);
    expect(problemOf(`\`\`\`\n${"x".repeat(2000)}\n${"y".repeat(2000)}\n\`\`\``)).toBeNull();
    expect(problemOf(`\`\`\`\n${"x".repeat(2001)}\nPets\n\`\`\``)).toBe(problem);
    expect(problemOf(`| ${"x".repeat(1980)} |\n|---|\n| ${"y".repeat(20)} |`)).toBe(problem);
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
    expect(limitProblemOf([heading])).toContain("a heading with more than 200 characters");
  });

  test("a document has 100 sections or fewer, and a short heading for each", () => {
    const sections = (count: number, name = "Rules") =>
      Array.from({ length: count }, (_, order) => ({ name, order, text: "No pets." }));
    expect(limitProblemOf(sections(100, "x".repeat(200)))).toBeNull();
    expect(limitProblemOf(sections(101))).toBe("The document has more than 100 sections.");
    expect(limitProblemOf(sections(1, "x".repeat(201)))).toContain(
      "has a heading with more than 200 characters.",
    );
  });

  test("a title has the limit of a section heading", () => {
    const section = { name: "Rules", order: 0, text: "No pets." };
    expect(limitProblemOf([section], "x".repeat(200))).toBeNull();
    const problem = "The document has a title with more than 200 characters.";
    expect(limitProblemOf([section], "x".repeat(201))).toBe(problem);
    expect(limitProblemOf([section], "\uFDFA".repeat(12))).toBe(problem);
  });

  test("the annex files are far below the limits", () => {
    for (const building of ANNEX_BUILDINGS) {
      const { sections } = annexHouseRules(building);
      expect(limitProblemOf(sections)).toBeNull();
      const rules = sections.map(({ text }) => rulesOf(text));
      expect(sections.length).toBeLessThan(12);
      expect(Math.max(...sections.map(({ name }) => name.length))).toBeLessThan(25);
      expect(Math.max(...rules.map(({ length }) => length))).toBeLessThan(10);
      expect(Math.max(...rules.flat().map(({ length }) => length))).toBeLessThan(200);
    }
  });
});
