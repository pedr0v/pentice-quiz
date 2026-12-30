import { describe, expect, test } from "vitest";
import { annexHouseRules } from "../../eval/sets.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import {
  checkNumbers,
  findPassage,
  findTrueDistractor,
  groundQuotes,
  prepareSection,
  runDeterministicGates,
} from "../../src/domain/gates.ts";
import { findSection } from "../../src/domain/house-rules.ts";
import { extractNumberTokens } from "../../src/domain/numbers.ts";
import { passageText, splitPassages } from "../../src/domain/passages.ts";
import { normalizeText } from "../../src/domain/text.ts";
import { cpuMs } from "../support/cpu-time.ts";

test("normalizeText removes marks, wraps and typographic characters", () => {
  expect(normalizeText("- Check-out is at **11:00 AM**.\n  Don’t be “late” — ever")).toBe(
    'check-out is at 11:00 am. don\'t be "late" - ever',
  );
  expect(normalizeText("_Network_ Guest_Wifi")).toBe("network guest_wifi");
});

describe("extractNumberTokens", () => {
  test.each([
    ["10:00 PM", ["10:00 pm"]],
    ["10 p.m.", ["10:00 pm"]],
    ["from 9:00 AM to 10:00 PM", ["9:00 am", "10:00 pm"]],
    ["until midnight", ["12:00 am"]],
    ["$40 per hour", ["$40"]],
    ["forty dollars", ["$40"]],
    ["$1,200.50", ["$1200.5"]],
    ["1,234,567 steps", ["1234567"]],
    ["rooms 1,2 and 3", ["1", "2", "3"]],
    ["rooms 1,2345", ["1", "2345"]],
    ["1,500 dollars", ["$1500"]],
    ["two hours", ["2"]],
    ["a twenty-four hour desk", ["24"]],
    ["three hundred steps", ["300"]],
    ["2.0 m", ["2"]],
    ["15kg", ["15"]],
    ["2.5kg or 24h", ["2.5", "24"]],
    ["level B1", ["b1"]],
    ["apartment 2B", ["2b"]],
    ["door A12B, not 12", ["a12b", "12"]],
    ["$20pp", ["$20"]],
    ["No one may use the pool", []],
    ["one of the blue bins", []],
    ["22:00", ["10:00 pm"]],
    ["0:30", ["12:30 am"]],
    ["10:00", ["10:00"]], // It can be the morning or the evening.
    ["Never in the chute", []],
  ])("%s", (text, tokens) => {
    expect([...extractNumberTokens(text)]).toEqual(tokens);
  });
});

const sectionWith = (text: string) => ({ name: "Any", order: 0, text });
const check = (option: string, quote: string) =>
  checkNumbers(
    {
      prompt: "What is the rule?",
      options: [option, "x", "y", "z"],
      correct: [0],
      quotes: [quote],
    },
    sectionWith(quote),
  );

test.each([
  ["digits", "1".repeat(200_000)],
  ["groups of thousands", `1${",111".repeat(50_000)}`],
  ["decimals", "1.1".repeat(70_000)],
  ["a list", "1,".repeat(100_000)],
])("the number tokens of a long text need linear time: %s", (_, text) => {
  const start = cpuMs();
  expect(extractNumberTokens(text).size).toBeGreaterThan(0);
  expect(cpuMs() - start).toBeLessThan(500);
});

describe("checkNumbers", () => {
  test("the same time with another meridiem fails", () => {
    expect(check("10:00 AM", "Quiet hours are 10:00 PM to 8:00 AM")).toContain("10:00 am");
  });

  test("a number word matches its digits", () => {
    expect(check("2 hours before check-in", "**two hours before check-in**")).toBeNull();
    expect(check("Seven days", "released within **7 days**")).toBeNull();
  });

  test("a price does not match a count with the same digits", () => {
    expect(check("$8", "The building has **8 parking spots**")).toContain("$8");
  });

  test("a number inside a name does not support a count", () => {
    const quote = "The building has 8 parking spots in the garage on level B1.";
    expect(check("1 parking spot", quote)).toContain("1 from the option");
    expect(check("8 spots on level B1", quote)).toBeNull();
    expect(check("On level B2", quote)).toContain("b2");
  });

  test("only the correct options need support", () => {
    const quotes = ["Lost key cards cost **$25** each."];
    const options = ["$25", "$30", "$35", "$40"];
    const candidate = { prompt: "What is the price?", options, correct: [0], quotes };
    expect(checkNumbers(candidate, sectionWith(quotes[0]!))).toBeNull();
  });
});

const harborCandidate = (changes: Partial<Candidate>) => ({
  section: "Noise",
  prompt: "What are the quiet hours?",
  options: ["10:00 PM to 8:00 AM", "9:00 PM to 7:00 AM", "Midnight to noon", "There are none"],
  correct: [0],
  quotes: ["Quiet hours are 10:00 PM to 8:00 AM every day."],
  ...changes,
});
const gateOf = (changes: Partial<Candidate>) => {
  const result = runDeterministicGates(
    harborCandidate(changes),
    annexHouseRules("harbor-lofts").sections,
  );
  return result.ok ? "accepted" : result.gate;
};

describe("a wrong option that follows from a correct option", () => {
  const checkPair = (right: string, wrong: string) =>
    findTrueDistractor({ options: ["A cat", right, wrong, "A dog"], correct: [1] });

  const above =
    "over, above, more than, taller than, higher than, longer than, wider than, larger than, heavier than, older than";
  const below =
    "under, below, up to, less than, fewer than, shorter than, lower than, smaller than, lighter than, younger than";
  test.each([
    ...above.split(", ").map((words) => [words, 4, 2]),
    ...below.split(", ").map((words) => [words, 2, 4]),
  ])("the rule on things %s 3 m is true for %s m and not for %s m", (words, part, more) => {
    const rule = (limit: unknown) => `Things ${words} ${limit} m must stay outside`;
    expect(checkPair(rule(3), rule(part))).toContain("follows from a correct option");
    expect(checkPair(rule(3), rule(more))).toBeNull();
  });

  test.each([
    ["must", "Readers under 14 must have a card", "Readers under 12 must have a card"],
    ["need", "Readers under 14 need a card", "Readers under twelve need a card"],
    ["cannot", "Trucks over 3.5 m cannot enter.", "trucks over **3.6 m** cannot enter"],
    ["can not", "Trucks over 3 m can not enter", "Trucks over 4 m can not enter"],
    ["may not", "Trucks over 3 m may not enter", "Trucks over 4 m may not enter"],
    ["do not", "Trucks over 3 m do not fit", "Trucks over 4 m do not fit"],
    ["are not", "Trucks over 3 m are not allowed", "Trucks over 4 m are not allowed"],
    [
      "years old",
      "Readers under 14 years old need a card",
      "Readers under 12 years old need a card",
    ],
  ])("rejects a smaller group with %s", (_, right, wrong) => {
    expect(checkPair(right, wrong)).toBe(
      `The wrong option "${wrong}" follows from a correct option`,
    );
  });

  test.each([
    ["another rule", "Readers under 14 need a card", "Readers under 12 need a parent"],
    ["another subject", "Readers under 14 need a card", "Visitors under 12 need a card"],
    ["a negated limit", "Trucks not over 3 m must pay", "Trucks not over 4 m must pay"],
    ["a limit after the verb", "You must be under 14 to enter", "You must be under 12 to enter"],
    ["a time", "Calls over 10:00 PM must wait", "Calls over 11:00 PM must wait"],
    ["no limit", "Rooms with 3 beds must pay", "Rooms with 2 beds must pay"],
    ["a value", "Up to 7 days", "Up to 2 days"],
    [
      "a value with a verb",
      "Takes up to 7 days after departure",
      "Takes up to 2 days after departure",
    ],
    ["a maximum time", "Stays up to 4 hours at a time", "Stays up to 2 hours at a time"],
    ["a minimum", "Be over 18 years old", "Be over 21 years old"],
    ["a count", "Has over 8 desks in the hall", "Has over 10 desks in the hall"],
    ["a price", "Readers under 14 pay $5 for a card", "Readers under 12 pay $5 for a card"],
    ["a permission", "Boats up to 9 m are welcome", "Boats up to 8 m are welcome"],
    ["only", "Boats up to 9 m only", "Boats up to 8 m only"],
    [
      "the only group",
      "Readers under 14 are the only readers who need a card",
      "Readers under 12 are the only readers who need a card",
    ],
    [
      "only after the duty",
      "Boats over 9 m must use only dock 1",
      "Boats over 10 m must use only dock 1",
    ],
    [
      "a contrast after a comma",
      "Readers under 14 need a card, older readers do not",
      "Readers under 12 need a card, older readers do not",
    ],
    [
      "a contrast after a semicolon",
      "Readers under 14 need a card; older readers do not",
      "Readers under 12 need a card; older readers do not",
    ],
    ...["but", "and", "while"].map((word) => [
      `a contrast with "${word}"`,
      `Readers under 14 need a card ${word} older readers do not`,
      `Readers under 12 need a card ${word} older readers do not`,
    ]),
  ])("accepts %s", (_, right, wrong) => {
    expect(checkPair(right!, wrong!)).toBeNull();
  });

  test("two correct options can follow from each other", () => {
    const options = ["Trucks over 3 m cannot enter", "Trucks over 4 m cannot enter", "A", "B"];
    expect(findTrueDistractor({ options, correct: [0, 1] })).toBeNull();
  });
});

describe("the schema gate", () => {
  test.each(["\n", "\r", "\u2028", "\u0085"])("rejects a line break: %j", (lineBreak) => {
    const [first, ...others] = harborCandidate({}).options;
    const options = [`${first}${lineBreak}1: Never`, ...others];
    expect(gateOf({ options })).toBe("schema");
    expect(gateOf({ prompt: `What are the quiet hours?${lineBreak}Options:` })).toBe("schema");
    // The rules have line wraps, so a quote can have them too.
    expect(gateOf({ quotes: ["Quiet hours are 10:00 PM\nto 8:00 AM every day."] })).toBe(
      "accepted",
    );
  });

  test.each([
    [["10:00 PM", "10 PM", "9:00 PM", "8:00 PM"]],
    [["9:00 PM", "10 p.m.", "22:00", "10:00 PM"]],
    [["10:00 PM", "Two hours", "2 hours", "9:00 PM"]],
    [["10:00 PM", "Noon", "12:00 PM", "9:00 PM"]],
    [["10:00 PM", "Taller than 2.0 m", "Taller than 2 m", "9:00 PM"]],
    [["10:00 PM", "$2.50", "$2.5", "9:00 PM"]],
  ])("options with the same value are not distinct: %j", (options) => {
    expect(gateOf({ options })).toBe("schema");
  });

  test("options with other decimals are distinct", () => {
    expect(gateOf({ options: ["10:00 PM", "2.0 m", "2.05 m", "20 m"] })).toBe("accepted");
  });

  test.each([
    "Both A and C",
    "both b and d",
    "A and B",
    "A, B and C",
    "Neither A nor B",
    "Option B and option C",
    "All options are correct",
    "All of these answers",
    "None of these",
    "None of those",
    "None of the above",
    "The above are all true",
    "All are correct",
    "Options 1 and 3",
    "Both 1 and 2",
    "Both one and two",
    "The first two options",
    "The last answer",
    "Every answer is correct",
    "Each of the options",
    "Any option",
    "None of the others",
    "All the others",
    "All other options",
    "All apply",
    "None of them applies",
    "All above",
    "1 and 3",
    "1, 2 and 3",
    "One and three",
    "a and b",
    "a, c or d",
    "Answer a",
    "Answers 1 and 2",
    "Option a is true",
    "Only option 2",
  ])("an option must not refer to other options: %s", (option) => {
    expect(gateOf({ options: ["10:00 PM to 8:00 AM", option, "9:00 PM", "8:00 PM"] })).toBe(
      "schema",
    );
  });

  test.each([
    "All guests in the building",
    "Both garages",
    "None",
    "A guest and a visitor",
    "The first two hours",
    "Both 1 and 2 bedroom apartments",
    "Every guest",
    "Any visitor with an answer from the office",
    "Dogs",
    "Answer a written warning",
    "Answer 2 questions at the front desk",
    "Leave a statement a day before check-in",
    "1 or 2",
    "1 and 2 bedroom apartments",
    "All the other guests",
    "All applicants",
    "One and a half hours",
  ])("an option can start with a similar word: %s", (option) => {
    expect(gateOf({ options: ["10:00 PM to 8:00 AM", option, "9:00 PM", "8:00 PM"] })).toBe(
      "accepted",
    );
  });

  test("a prompt must not speak about its own answer", () => {
    expect(gateOf({ prompt: "What is the correct answer about quiet hours?" })).toBe("schema");
  });
});

describe("numbers in the prompt", () => {
  test.each([
    ["When do the quiet hours that start at 10:00 PM end?", "accepted"],
    ["When do the quiet hours that start at 9:00 PM end?", "numbers"],
    ["Who pays $50 for noise in the quiet hours?", "numbers"],
    ["What happens after three noise complaints?", "numbers"],
    ["Which two statements about the quiet hours are true?", "accepted"],
    ["Select the two true statements about quiet hours.", "accepted"],
  ])("%s: %s", (prompt, gate) => {
    expect(gateOf({ prompt })).toBe(gate);
  });
});

describe("findPassage", () => {
  const section = prepareSection({
    name: "Pool",
    order: 0,
    text:
      "Bring no pets to the pool. No pets.\n\n---\n\n### Rules\n\nNot allowed:\n- Glass near it\n" +
      "- Dogs\n\n| Unit | Fee |\n|---|---|\n| Loft | $20 |",
  });

  test.each([
    ["No pets.", "No pets."],
    ["no pets", "No pets."],
    ["- Dogs", "Not allowed: Dogs"],
    ["Dogs.", "Not allowed: Dogs"],
    ["Glass near it.", "Not allowed: Glass near it"],
    ["| Loft | $20 |", "| Unit | Fee | | Loft | $20 |"],
    ["pets to the pool", "Bring no pets to the pool."],
  ])("the complete rule of %j is %j", (quote, passage) => {
    expect(findPassage(quote, section)).toBe(passage);
  });

  test.each([
    ["a part of a rule that is too short", "pets"],
    ["a subheading", "Rules"],
    ["the name of the section", "# Pool"],
    ["an introduction", "Not allowed:"],
    ["marks without a word", "---"],
    ["an empty text", ""],
    ["an invented rule", "No glass."],
  ])("%s has none", (_, quote) => {
    expect(findPassage(quote, section)).toBeNull();
  });

  const lists = prepareSection({
    name: "Pets",
    order: 0,
    text:
      "### Pets and other animals in the units\n\nAllowed in the units on each floor:\n- Dogs\n- Cats\n\n" +
      "Not allowed in the pool:\n- Dogs\n- Birds\n\n### Fish\n\n- Fish\n\n" +
      "| Unit type | Pet fee per stay |\n|---|---|\n| Studio | $20 |",
  });
  test.each([
    ["a short rule of two lists", "Dogs"],
    ["a long subheading", "Pets and other animals in the units"],
    ["a long introduction", "Allowed in the units on each floor:"],
    ["the header row of a table", "| Unit type | Pet fee per stay |"],
  ])("%s has none", (_, quote) => {
    expect(findPassage(quote, lists)).toBeNull();
  });

  test.each([
    ["Allowed in the units on each floor: Dogs", "Allowed in the units on each floor: Dogs"],
    ["Birds", "Not allowed in the pool: Birds"],
    ["Fish", "Fish"],
  ])("the only rule of %j is %j", (quote, passage) => {
    expect(findPassage(quote, lists)).toBe(passage);
  });

  test("a quote over more than 4000 characters of rules has none", () => {
    const listOf = (length: number) =>
      prepareSection({
        name: "Pool",
        order: 0,
        text: `${"x".repeat(length)}:\n- no dogs\n- no cats`,
      });
    expect(findPassage("no dogs no cats", listOf(1991))).not.toBeNull();
    expect(findPassage("no dogs no cats", listOf(1992))).toBeNull();
  });
});

describe("groundQuotes", () => {
  const harbor = annexHouseRules("harbor-lofts").sections;
  const ground = (section: string, ...quotes: string[]) =>
    groundQuotes(quotes, findSection(harbor, section)!);

  test("a quote across a line wrap, with no Markdown marks, gives its complete sentence", () => {
    expect(ground("Parking", "A spot must be booked in advance and costs $18 per night")).toEqual({
      ok: true,
      passages: [
        "A spot must be booked in advance and costs $18 per night; it is not included in the reservation.",
      ],
    });
  });

  test("a quote that omits the negation gives the sentence with the negation", () => {
    expect(ground("Guests and visitors", "allowed in any unit or on the roof terrace.")).toEqual({
      ok: true,
      passages: ["Parties and events are not allowed in any unit or on the roof terrace."],
    });
  });

  test("a quote over two sentences gives both, and two quotes of one sentence give one", () => {
    expect(ground("Deposits and damages", "$25 each")).toMatchObject({ ok: false }); // 2 words
    expect(
      ground(
        "Emergencies",
        "ends of every hallway. Do not use the elevator",
        "at both ends of every hallway. Do not",
      ),
    ).toEqual({
      ok: true,
      passages: [
        "Fire exits are at both ends of every hallway. Do not use the elevator during a fire alarm.",
      ],
    });
  });

  test("one quote that is not verbatim fails the question", () => {
    const result = ground(
      "Parking",
      "Vehicles taller than 2.0 m do not fit",
      "Vehicles taller than 3.0 m do not fit",
    );
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("3.0 m") });
  });

  const help = {
    name: "Help",
    order: 0,
    text: "Lockouts after 11:00 PM cost $80.50 for each door.",
  };
  test.each([
    ["starts inside a time", "1:00 PM cost $80.50 for"],
    ["starts after the colon of a time", "00 PM cost $80.50 for"],
    ["ends inside a time", "Lockouts after 11"],
    ["ends inside a price", "after 11:00 PM cost $80"],
    ["starts inside a word", "outs after 11:00 PM cost"],
    ["ends inside a word", "cost $80.50 for each do"],
    ["hides the end of a price behind a period", "after 11:00 PM cost $80."],
    ["hides the end of a time behind an ellipsis", "Lockouts after 11..."],
    ["has only marks", '"... ... ... ... ..."'],
  ])("a quote that %s is not grounded", (_, quote) => {
    expect(groundQuotes([quote], help)).toMatchObject({ ok: false });
  });

  const VISITORS =
    "Visitors may come until 9:00 PM and must sign in at the concierge desk. No pets.";
  const visitors = { name: "Visitors", order: 0, text: VISITORS };
  test.each([
    ["with a period at the cut", "Visitors may come until **9:00 PM**."],
    ["with an ellipsis at the cut", "Visitors may come until 9:00 PM…"],
    ["with dots at the cut", "Visitors may come until 9:00 PM ..."],
    ["with an ellipsis at the start", "… may come until 9:00 PM"],
    ["with dots at the start", "...until 9:00 PM and must sign in"],
    ["with dots before a number", "...9:00 PM and must sign in"],
    ["in quotation marks", "“Visitors may come until 9:00 PM.”"],
    ["with a zero-width space", "Visitors\u200b may come until 9:00 PM"],
  ])("a cut sentence %s gives its complete sentence", (_, quote) => {
    const passages = [VISITORS.replace(" No pets.", "")];
    expect(groundQuotes([quote], visitors)).toEqual({ ok: true, passages });
  });

  test("the period at the end counts for the minimum length", () => {
    const section = { name: "Pets", order: 0, text: "Ask a doorman. Pets are ok." };
    expect(groundQuotes(["Pets are ok."], section)).toMatchObject({ ok: true });
    expect(groundQuotes(["Pets are ok"], section)).toMatchObject({ ok: false });
  });

  test.each(["is a gym....", '"is a gym"', "...is a gym", '"""is a gym."""'])(
    "other marks do not count for the minimum length: %s",
    (quote) => {
      const section = { name: "Gym", order: 0, text: "Floor 2 is a gym." };
      expect(groundQuotes([quote], section)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("too short"),
      });
    },
  );

  test("the period at the start of a number is a part of the number", () => {
    const section = {
      name: "Copies",
      order: 0,
      text: "Each copy costs .50 dollars. Pay 50 dollars later.",
    };
    expect(groundQuotes([".50 dollars later"], section)).toMatchObject({ ok: false });
    expect(groundQuotes(['"copy costs .50"'], section)).toMatchObject({ ok: true });
    expect(groundQuotes(["50 dollars later"], section)).toMatchObject({ ok: true });
  });

  test("a zero-width space in the section hides no quote", () => {
    const section = { ...visitors, text: VISITORS.replace("come", "co\u200bme") };
    expect(groundQuotes(["Visitors may come until"], section)).toMatchObject({ ok: true });
  });

  test("a quote can end before a colon", () => {
    const text = "Three bins are under the sink: general, organic, recyclables.";
    const section = { name: "Waste", order: 0, text };
    expect(groundQuotes(["Three bins are under the sink"], section)).toEqual({
      ok: true,
      passages: [text],
    });
  });

  test("a quote refers to 4000 characters of rules or fewer, with each introduction", () => {
    const listOf = (length: number) => ({
      name: "Pool",
      order: 0,
      text: `${"x".repeat(length)}:\n- no dogs\n- no cats`,
    });
    // Each of the two rules has the introduction, a colon, a space and 7 characters.
    expect(groundQuotes(["no dogs no cats"], listOf(1991))).toMatchObject({ ok: true });
    expect(groundQuotes(["no dogs no cats"], listOf(1992))).toEqual({
      ok: false,
      reason: 'The quote refers to more than 4000 characters of rules: "no dogs no cats"',
    });
  });

  test("the number gate reads the complete sentence", () => {
    const candidate = {
      section: "Check-in and check-out",
      prompt: "How much does late check-out cost?",
      options: ["$40 per hour", "$30 per hour", "$20 per hour", "$10 per hour"],
      correct: [0],
      quotes: ["Late check-out costs"],
    };
    expect(runDeterministicGates(candidate, harbor)).toMatchObject({
      ok: true,
      candidate: {
        quotes: [
          "Late check-out costs $40 per hour and must be requested before 8:00 PM the night before.",
        ],
      },
    });
  });
});

const rulesOf = (text: string) => splitPassages(text).map(passageText);

describe("splitPassages", () => {
  test("splits sentences and list items, and joins wrapped lines", () => {
    const text =
      "Intro line\nwith a wrap. **Second** one!\n\n- First item\n- Item two. It ends\n  here.\n1. Step";
    expect(rulesOf(text)).toEqual([
      "Intro line with a wrap.",
      "Second one!",
      "First item",
      "Item two.",
      "It ends here.",
      "1. Step",
    ]);
  });

  test("does not split a number or an abbreviation", () => {
    for (const text of [
      "Cars above 2.0 m do not fit.",
      "Quiet hours start at 10 p.m. Monday to Friday.",
      "Use door No. 5 or the lobby, e.g. The Yard.",
      "Do not park on Mon. 8:00 AM to 10:00 AM, because the city cleans the street.",
      "The pool opens at 8 a.m. Bring a towel.",
      "The office opens at 9:00a.m. Monday to Fri. 9 to 5 is typical.",
      "No parking from Dec. 24 to Jan. 2.",
    ]) {
      expect(rulesOf(text)).toEqual([text]);
    }
  });

  test("needs linear time", () => {
    const start = cpuMs();
    for (const text of [
      "*".repeat(200_000),
      ". ".repeat(100_000),
      "!)".repeat(100_000),
      "- ".repeat(100_000),
      `a${"\n".repeat(200_000)}`,
      `a${" ".repeat(200_000)}`,
      `a${"_".repeat(200_000)}`,
      "a_".repeat(100_000),
    ]) {
      splitPassages(text);
      splitPassages(`${text}x`);
    }
    expect(cpuMs() - start).toBeLessThan(1000);
  });
});
