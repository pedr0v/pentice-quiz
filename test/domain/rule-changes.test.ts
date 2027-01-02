import { describe, expect, test } from "vitest";
import { ANNEX_BUILDINGS, annexMarkdown } from "../../eval/sets.ts";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import {
  compareRules,
  listRules,
  markWords,
  normalizeRule,
} from "../../src/domain/rule-changes.ts";
import type { RuleChange, TextPart } from "../../src/rule-updates/contract.ts";
import { cpuMs } from "../support/cpu-time.ts";
import { replaced, texts } from "../support/rule-updates.ts";

const HARBOR = annexMarkdown("harbor-lofts");
const PINE = annexMarkdown("pine-court");

const rulesOf = (markdown: string) => listRules(parseHouseRules(markdown)!)!;
const compare = (before: string, now: string) => compareRules(rulesOf(before), rulesOf(now));
/** Two versions of one section. */
const compareSection = (before: string, now: string) =>
  compare(`# Oak House\n\n## Pool\n\n${before}`, `# Oak House\n\n## Pool\n\n${now}`);

/** Shows the changed words between brackets. */
const marked = (parts: TextPart[] | undefined) =>
  parts?.map(({ text, changed }) => (changed ? `[${text}]` : text)).join("");
const markedSides = ({ before, now }: RuleChange) => [marked(before?.parts), marked(now?.parts)];

describe("the rules of the annex files", () => {
  test("are 36 and 41, and each one has its own key", () => {
    const counts = ANNEX_BUILDINGS.map((building) => {
      const rules = rulesOf(annexMarkdown(building));
      expect(new Set(rules.map(({ key }) => key)).size).toBe(rules.length);
      return rules.length;
    });
    expect(counts).toEqual([36, 41]);
  });

  test("a key is the SHA-256 of the normalized text", () => {
    for (const { key } of rulesOf(HARBOR)) expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a sentence has the paragraph or the list item around it as its context", () => {
    const find = (markdown: string, start: string) =>
      rulesOf(markdown).find(({ text }) => text.startsWith(start))!;
    expect(find(PINE, "The second ends")).toMatchObject({
      section: "Quiet",
      context:
        "Quiet hours are 9:00 PM to 7:00 AM. The floors are wood, so please no hard shoes indoors " +
        "after 9:00 PM. Residents report noise directly to the concierge, and the first complaint " +
        "is a written warning. The second ends the stay.",
    });
    expect(find(HARBOR, "It stops working").context).toBe(
      "Your door code arrives by SMS two hours before check-in. It stops working at check-out time.",
    );
    // This rule is the complete list item.
    expect(find(HARBOR, "Lost key cards").context).toBeNull();
  });

  test("each context contains its rule", () => {
    const rules = [...rulesOf(HARBOR), ...rulesOf(PINE)];
    expect(rules.filter(({ text, context }) => context?.includes(text) === false)).toEqual([]);
    expect(rules.filter(({ context }) => context !== null).length).toBeGreaterThan(40);
  });
});

describe("a change of format gives no change", () => {
  test.each([
    ["the same text", (text: string) => text],
    ["no bold marks", (text: string) => text.replaceAll("**", "")],
    ["other bullets", (text: string) => text.replace(/^- /gm, "* ")],
    ["numbers in place of bullets", (text: string) => text.replace(/^- /gm, "1. ")],
    ["one line for each item", (text: string) => text.replace(/\n {2}(?=\S)/g, " ")],
    ["Windows line ends", (text: string) => text.replaceAll("\n", "\r\n")],
    ["typographic quotes", (text: string) => text.replaceAll("'", "\u2019")],
    ["other dashes", (text: string) => text.replaceAll("-in", "\u2011in")],
    ["no-break spaces", (text: string) => text.replaceAll(" PM", "\u00A0PM")],
    ["zero-width characters", (text: string) => text.replaceAll("Wi-Fi", "Wi-\u200BFi")],
    ["lines between the sections", (text: string) => text.replace(/^## /gm, "---\n\n## ")],
    ["another title", (text: string) => text.replace(/^# .*/m, "# Another title")],
    ["another heading level", (text: string) => text.replace(/^## /gm, "### ")],
    ["other section names", (text: string) => text.replace(/^## (.*)/gm, "## About $1")],
    [
      "the sections in reverse order",
      (text: string) => {
        const [start, ...sections] = text.split(/^(?=## )/m);
        return [start, ...sections.map((section) => `${section.trim()}\n\n`).toReversed()].join("");
      },
    ],
  ])("%s", (_, edit) => {
    for (const markdown of [HARBOR, PINE]) expect(compare(markdown, edit(markdown))).toEqual([]);
  });

  test("another number of a list item", () => {
    const now = "1. Bring a towel.\n2. No glass.\n3. No food.";
    expect(texts(compareSection("1. No glass.\n2. No food.", now))).toEqual([
      [null, "Bring a towel."],
    ]);
  });

  test("another width of a table", () => {
    const before = "| Unit | Fee |\n| --- | --- |\n| Studio | $20 |\n| Loft | $30 |";
    const now = "|Unit|Fee|\n|---|---|\n|Studio|$20|\n|Loft|$35|";
    expect(texts(compareSection(before, now))).toEqual([
      ["| Unit | Fee | | Loft | $30 |", "|Unit|Fee| |Loft|$35|"],
    ]);
  });
});

describe("the changes", () => {
  test("a different rule has the two sides, and only the different words have a mark", () => {
    const now = replaced(HARBOR, "**$18 per night**", "**$22 per night**");
    const changes = compare(HARBOR, now);
    expect(changes).toHaveLength(1);
    expect(markedSides(changes[0]!)).toEqual([
      "A spot must be booked in advance and costs [$18] per night; it is not included in the reservation.",
      "A spot must be booked in advance and costs [$22] per night; it is not included in the reservation.",
    ]);
    expect(changes[0]!.now).toMatchObject({
      section: "Parking",
      context: expect.stringMatching(/^The building has 8 parking spots .* costs \$22 per night;/),
    });
    expect(changes[0]!.before!.context).toContain("$18");
    expect(changes[0]!.before!.ruleKey).not.toBe(changes[0]!.now!.ruleKey);
  });

  test("a capital letter counts", () => {
    const [change, ...rest] = compare(
      HARBOR,
      replaced(HARBOR, "HarborLofts-Guest", "harborlofts-guest"),
    );
    expect(rest).toEqual([]);
    expect(markedSides(change!)).toEqual([
      "Wi-Fi: network [HarborLofts-Guest,] password in your welcome message.",
      "Wi-Fi: network [harborlofts-guest,] password in your welcome message.",
    ]);
  });

  test("a new rule has no old side, and a rule that is gone has no new side", () => {
    const added = replaced(PINE, "## Cars", "The sauna opens at noon.\n\n## Cars");
    expect(texts(compare(PINE, added))).toEqual([[null, "The sauna opens at noon."]]);
    expect(texts(compare(added, PINE))).toEqual([["The sauna opens at noon.", null]]);
    expect(compare(PINE, added)[0]!.now!.parts).toEqual([
      { text: "The sauna opens at noon.", changed: false },
    ]);
  });

  test("a rule that moves to another section is no change", () => {
    const rule = "- Lost key cards cost **$25** each.\n";
    const moved = replaced(
      replaced(HARBOR, rule, ""),
      "## Amenities\n\n",
      `## Amenities\n\n${rule}`,
    );
    expect(compare(HARBOR, moved)).toEqual([]);
  });

  test("the new texts come in the order of the new version, and then the rules that are gone", () => {
    const before =
      "- Aaa one two.\n- Bbb one two.\n- Ccc gone here now.\n- Ddd stays.\n- Eee gone too.";
    const now = "- New first rule here.\n- Bbb one three.\n- Ddd stays.\n- Aaa one three.";
    expect(texts(compareSection(before, now))).toEqual([
      [null, "New first rule here."],
      ["Bbb one two.", "Bbb one three."],
      ["Aaa one two.", "Aaa one three."],
      ["Ccc gone here now.", null],
      ["Eee gone too.", null],
    ]);
  });

  test("a text that is there two times gives one change", () => {
    expect(compareSection("No glass.", "No glass.\n\nNo glass.")).toEqual([]);
    expect(compareSection("No glass.\n\nNo glass.", "No glass.")).toEqual([]);
    expect(texts(compareSection("No glass.", "No glass.\n\nNo food.\n\nNo food."))).toEqual([
      [null, "No food."],
    ]);
    expect(texts(compareSection("No glass.\n\nNo food.\n\nNo food.", "No glass."))).toEqual([
      ["No food.", null],
    ]);
  });

  test("another introduction changes each item of its list", () => {
    const changes = compareSection(
      "Never allowed here:\n- Glass\n- Food",
      "Now allowed here:\n- Glass\n- Food",
    );
    expect(texts(changes)).toEqual([
      ["Never allowed here: Glass", "Now allowed here: Glass"],
      ["Never allowed here: Food", "Now allowed here: Food"],
    ]);
    // The item of a list is complete, so it has no context.
    expect(changes[0]!.now!.context).toBeNull();
  });
});

describe("a deeper heading", () => {
  test("is one rule, so another text of it is a change", () => {
    const before = "### Weekdays\n\nOpen from 8 AM.";
    const now = "### Every day\n\nOpen from 8 AM.";
    const changes = compareSection(before, now);
    expect(texts(changes)).toEqual([
      [null, "Every day"],
      ["Weekdays", null],
    ]);
    expect(changes[0]!.now).toMatchObject({ section: "Pool", context: null });
  });

  test("comes in the order of the document, also below a deeper heading", () => {
    const rules = rulesOf(
      "# Oak\n\n## Pool\n\nNo glass.\n\n### Hours\n#### In *June*\n\nOpen all day.",
    );
    expect(rules.map(({ text }) => text)).toEqual([
      "No glass.",
      "Hours",
      "In June",
      "Open all day.",
    ]);
  });

  test("that introduces a list is a rule next to the items of the list", () => {
    const list = "### Not allowed:\n- Glass\n- Food";
    const rules = rulesOf(`# Oak\n\n## Pool\n\n${list}`);
    expect(rules.map(({ text }) => text)).toEqual([
      "Not allowed:",
      "Not allowed: Glass",
      "Not allowed: Food",
    ]);
  });

  test("with another level or number is no change", () => {
    expect(compareSection("### 1. Hours\n\nOpen.", "#### 2. Hours ####\n\nOpen.")).toEqual([]);
  });
});

describe("inline code", () => {
  const shown = (text: string) =>
    rulesOf(`# Oak\n\n## Gate\n\n${text}`).map((rule) => [rule.text, rule.context]);

  test.each([
    ["The code is `1234`.", "The code is `*1234`.", "The code is *1234."],
    ["Use `guest_`.", "Use `guest`.", "Use guest."],
    ["Use `_guest_`.", "Use `guest`.", "Use guest."],
    ["Type ``a`b``.", "Type ``ab``.", "Type ab."],
    ["Type `a\u2013b`.", "Type `a-b`.", "Type a-b."],
    ["Type `a|b`.", "Type `a | b`.", "Type a | b."],
    ["Type `12  34`.", "Type `12 34`.", "Type 12 34."],
    ["- `1) 1234`", "- `2) 1234`", "2) 1234"],
    ["`2. 99`", "`3. 99`", "3. 99"],
    ["- `a) 1234`", "- `b) 1234`", "b) 1234"],
    ["- `• 1234`", "- `1234`", "1234"],
    ["```\n+ 1234\n```", "```\n- 1234\n```", "- 1234"],
    ["```\n1. 1234\n```", "```\n2. 1234\n```", "2. 1234"],
  ])("%j to %j is a change", (before, now, text) => {
    expect(compareSection(before, now)).toHaveLength(1);
    expect(shown(now)).toEqual([[text, null]]);
  });

  test("keeps its marks in the rule and in the context", () => {
    expect(shown("- **Gate:** type `*12_34*#` *now*. Then push.")).toEqual([
      ["Gate: type *12_34*# now.", "Gate: type *12_34*# now. Then push."],
      ["Then push.", "Gate: type *12_34*# now. Then push."],
    ]);
  });

  test("keeps its marks in a code block", () => {
    expect(shown("```\n*1234_\n```")).toEqual([["*1234_", null]]);
  });

  test("does not start at a mark without an end, and does not go into the next item", () => {
    expect(shown("- A ` mark and **bold** text.\n- Another ` mark and **bold** text.")).toEqual([
      ["A mark and bold text.", null],
      ["Another mark and bold text.", null],
    ]);
  });

  test("gives no change if only the spaces at its ends or around its lines change", () => {
    expect(compareSection("Type ` 12 34 ` now.", "Type `12 34` now.")).toEqual([]);
    expect(compareSection("```\n12 34\n```", "```\n  12 34\n\n```")).toEqual([]);
  });

  test("gives no change if only its marks go", () => {
    expect(compareSection("The code is `1234`.", "The code is 1234.")).toEqual([]);
  });

  test("with many marks does not need quadratic time", () => {
    const runs = Array.from({ length: 500 }, (_, index) => "`".repeat(index + 1)).join(" ");
    const start = cpuMs();
    shown(`${"` ".repeat(5000)}${runs}`);
    expect(cpuMs() - start).toBeLessThan(500);
  });
});

describe("the pairs", () => {
  const isPair = (before: string, now: string) => compareSection(before, now).length === 1;

  test("need half of the words of the longer text", () => {
    expect(isPair("one two three four.", "one two five six.")).toBe(true);
    expect(isPair("one two three four.", "one seven five six.")).toBe(false);
    expect(isPair("one two.", "one two three four five.")).toBe(false);
    // A word counts one time for each place.
    expect(isPair("no no no no.", "no yes yes yes.")).toBe(false);
  });

  test("need the same section", () => {
    const before = "# Oak\n\n## Pool\n\nIt opens at 8 AM.\n\n## Gym\n\nNo food.";
    const now = "# Oak\n\n## Pool\n\nNo glass.\n\n## Gym\n\nIt opens at 9 AM.\n\nNo food.";
    expect(texts(compare(before, now))).toEqual([
      [null, "No glass."],
      [null, "It opens at 9 AM."],
      ["It opens at 8 AM.", null],
    ]);
  });

  test("go across a renamed section", () => {
    const document = (heading: string, hour: number) =>
      `# Oak\n\n## Pool\n\nNo glass.\n\n## ${heading}\n\nQuiet hours start at ${hour} PM.`;
    const changes = compare(document("Noise", 10), document("Quiet hours", 9));
    expect(texts(changes)).toEqual([["Quiet hours start at 10 PM.", "Quiet hours start at 9 PM."]]);
    expect(changes[0]).toMatchObject({
      before: { section: "Noise" },
      now: { section: "Quiet hours" },
    });
    expect(markedSides(changes[0]!)).toEqual([
      "Quiet hours start at [10] PM.",
      "Quiet hours start at [9] PM.",
    ]);
  });

  test("take the best candidate", () => {
    const before = "Towels cost two dollars per day.";
    const now = "Chairs cost six dollars per day.\n\nTowels cost three dollars per day.";
    expect(texts(compareSection(before, now))).toEqual([
      [null, "Chairs cost six dollars per day."],
      [before, "Towels cost three dollars per day."],
    ]);
  });

  test("do not include two candidates with the same score", () => {
    const now = "Towels cost three dollars.\n\nTowels cost four dollars.";
    expect(texts(compareSection("Towels cost two dollars.", now))).toEqual([
      [null, "Towels cost three dollars."],
      [null, "Towels cost four dollars."],
      ["Towels cost two dollars.", null],
    ]);
  });
});

describe("the word marks", () => {
  const marks = (before: string, now: string) => {
    const result = markWords(before, now);
    return [marked(result.before), marked(result.now)];
  };

  test.each([
    ["a b c", "a x c", "a [b] c", "a [x] c"],
    ["a b c", "a c", "a [b] c", "a c"],
    ["a c", "a b c d", "a c", "a [b] c [d]"],
    ["a b", "c d", "[a b]", "[c d]"],
    ["a b c d e", "a x c y e", "a [b] c [d] e", "a [x] c [y] e"],
    ["a a", "a a a", "a a", "a a [a]"],
    // The marks compare the words without their typographic form.
    ["the guest's key", "the guest\u2019s card", "the guest's [key]", "the guest\u2019s [card]"],
  ])("%j and %j", (before, now, oldMarks, newMarks) => {
    expect(marks(before, now)).toEqual([oldMarks, newMarks]);
  });

  test("the parts together are the text", () => {
    const before = rulesOf(HARBOR);
    const now = rulesOf(PINE);
    for (const [index, rule] of before.entries()) {
      const other = now[index]!;
      const result = markWords(rule.text, other.text);
      expect(result.before.map(({ text }) => text).join("")).toBe(rule.text);
      expect(result.now.map(({ text }) => text).join("")).toBe(other.text);
    }
  });
});

test("the normalization keeps the capital letters", () => {
  expect(normalizeRule("The Wi-Fi is \u201CGuest_Wifi\u201D \u2013 |free|")).toBe(
    'The Wi-Fi is "Guest_Wifi" - | free |',
  );
});

describe("the limits of a comparison", () => {
  const list = (count: number, item: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => `- ${item(index)}`).join("\n");
  const document = (...sections: string[]) =>
    parseHouseRules(
      `# Oak\n${sections.map((text, index) => `\n## S${index}\n\n${text}\n`).join("")}`,
    )!;

  test("a version has 700 rules at most", () => {
    const first = list(400, (index) => `a${index}`);
    expect(
      listRules(
        document(
          first,
          list(300, (index) => `b${index}`),
        ),
      ),
    ).toHaveLength(700);
    expect(
      listRules(
        document(
          first,
          list(301, (index) => `b${index}`),
        ),
      ),
    ).toBeNull();
  });

  test("the length of a version includes an introduction for each item of its list", () => {
    const withIntroduction = (length: number) => `${"x".repeat(length)}:\n${list(300, String)}`;
    expect(listRules(document(withIntroduction(450)))).toHaveLength(300);
    expect(listRules(document(withIntroduction(500)))).toBeNull();
  });

  test("a comparison with too many words to compare has each change, without pairs", () => {
    const rules = (count: number, version: number) =>
      list(count, (index) => `Door ${index} opens at ${version} AM for each guest`);
    const pairsOf = (count: number) => {
      const changes = compareSection(rules(count, 8), rules(count, 9));
      return { all: changes.length, pairs: changes.filter((c) => c.before && c.now).length };
    };
    expect(pairsOf(150)).toEqual({ all: 150, pairs: 150 });
    expect(pairsOf(400)).toEqual({ all: 800, pairs: 0 });
  });

  test("a text with too many changed parts has one mark between its equal ends", () => {
    const text = (word: string) => `start ${`same ${word} `.repeat(30)}end`;
    const { before, now } = markWords(text("old"), text("new"));
    expect(before.map(({ changed }) => changed)).toEqual([false, true, false]);
    expect(now.map((part) => part.text).join("")).toBe(text("new"));
  });
});
