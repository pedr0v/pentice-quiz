import { describe, expect, test } from "vitest";
import { annexHouseRules } from "../../eval/sets.ts";
import {
  type BankQuestion,
  GENERATION_STRATEGIES,
  type GenerationContext,
  type SectionTries,
} from "../../src/generation/strategies.ts";

const rules = annexHouseRules("harbor-lofts");
const names = rules.sections.map(({ name }) => name);
const context = (changes: Partial<GenerationContext> = {}): GenerationContext => ({
  rules,
  bank: [],
  missed: [],
  ...changes,
});
const question = (changes: Partial<BankQuestion>): BankQuestion => ({
  id: 1,
  section: "Parking",
  prompt: "How much does a spot cost?",
  quotes: ["Vehicles taller than 2.0 m do not fit in the garage."],
  strategy: "by_section",
  ...changes,
});
const passagesOf = (batches: ReturnType<(typeof GENERATION_STRATEGIES)["by_risk"]>) =>
  batches.flatMap(({ passages }) => passages);

describe("by_section", () => {
  const plan = GENERATION_STRATEGIES.by_section;

  test("sends all sections in batches of 4, with 2 questions per section", () => {
    const batches = plan(context());
    expect(batches.map(({ passages }) => passages.length)).toEqual([4, 4, 1]);
    expect(passagesOf(batches).map(({ section }) => section)).toEqual(names);
    expect(batches.every(({ questionsPerPassage }) => questionsPerPassage === 2)).toBe(true);
  });

  test("skips a section that already has its questions", () => {
    const complete = names.flatMap((section) => [question({ section }), question({ section })]);
    expect(plan(context({ bank: complete }))).toEqual([]);

    const bank = complete.filter(({ section }) => section !== "Noise").slice(1);
    const missing = passagesOf(plan(context({ bank })));
    expect(missing.map(({ section }) => section)).toEqual([names[0], "Noise"]);
    expect(missing.map(({ avoid }) => avoid.length)).toEqual([1, 0]);
  });

  test("asks for more questions per section if the document has few sections", () => {
    const parking = rules.sections.filter(({ name }) => name === "Parking");
    const batches = plan(context({ rules: { ...rules, sections: parking } }));
    expect(batches).toMatchObject([{ questionsPerPassage: 12 }]);
  });
});

describe("by_risk", () => {
  const plan = GENERATION_STRATEGIES.by_risk;

  test("sends the 8 sentences with the highest risk, not complete sections", () => {
    const passages = passagesOf(plan(context()));
    expect(passages).toHaveLength(8);
    const texts = passages.map(({ text }) => text);
    expect(texts).toContain("Two noise complaints in one stay end the stay without a refund.");
    expect(texts).toContain(
      "A car parked in the garage without a booking is towed at the owner's expense.",
    );
    expect(texts).not.toContain("Check-in opens at 4:00 PM.");
    for (const { section, text } of passages) {
      expect(rules.sections.find(({ name }) => name === section)!.text).not.toBe(text);
    }
  });

  test("does nothing for rules without a risk", () => {
    const sections = [{ name: "Gym", order: 0, text: "The gym is on the ground floor." }];
    expect(plan(context({ rules: { title: "T", sections } }))).toEqual([]);
  });

  test("a second run skips a sentence that has a question of this strategy", () => {
    const [first] = passagesOf(plan(context()));
    const about = { section: first!.section, quotes: [first!.text], prompt: "Old prompt?" };
    const other = passagesOf(plan(context({ bank: [question(about)] })));
    expect(other[0]).toEqual({ ...first, avoid: ["Old prompt?"] });
    const own = passagesOf(plan(context({ bank: [question({ ...about, strategy: "by_risk" })] })));
    expect(own).toHaveLength(7);
    expect(own).not.toContainEqual(expect.objectContaining({ text: first!.text }));
  });
});

test("by_section sends the sections with the fewest complete tries, and a stopped try last", () => {
  const plan = GENERATION_STRATEGIES.by_section;
  const sectionsAfter = (tries: [string, SectionTries][]) =>
    passagesOf(plan(context({ tries: new Map(tries) }))).map(({ section }) => section);
  const all = sectionsAfter([]);
  expect(all.length).toBeGreaterThan(3);
  const complete = { complete: 1, stopped: 0 };
  const [first, second, ...rest] = all;
  expect(
    sectionsAfter([
      [first!, complete],
      [second!, { complete: 0, stopped: 1 }],
    ]),
  ).toEqual([...rest, second]);
  // After each section had its try, all of them get a second one.
  expect(sectionsAfter(all.map((name) => [name, complete]))).toEqual(all);
});

describe("by_past_mistakes", () => {
  const plan = GENERATION_STRATEGIES.by_past_mistakes;

  test("sends the quotes of the missed questions, and names the old prompt", () => {
    const missed = question({});
    expect(plan(context({ bank: [missed], missed: [missed] }))).toEqual([
      {
        questionsPerPassage: 2,
        passages: [{ section: "Parking", text: missed.quotes[0], avoid: [missed.prompt] }],
      },
    ]);
  });

  test("does nothing without a mistake, or after it wrote its question", () => {
    expect(plan(context({ bank: [question({})] }))).toEqual([]);
    const missed = question({});
    const bank = [missed, question({ id: 2, strategy: "by_past_mistakes" })];
    expect(plan(context({ bank, missed: [missed] }))).toEqual([]);
  });
});
