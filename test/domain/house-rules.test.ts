import { describe, expect, test } from "vitest";
import { annexHouseRules } from "../../eval/sets.ts";
import { findSection, parseHouseRules } from "../../src/domain/house-rules.ts";
import { cpuMs } from "../support/cpu-time.ts";

test("Harbor Lofts has a title and 9 sections in document order", () => {
  const { title, sections } = annexHouseRules("harbor-lofts");
  expect(title).toBe("Harbor Lofts — House Rules");
  expect(sections.map(({ name }) => name)).toEqual([
    "Check-in and check-out",
    "Guests and visitors",
    "Noise",
    "Parking",
    "Smoking and pets",
    "Deposits and damages",
    "Trash and recycling",
    "Amenities",
    "Emergencies",
  ]);
  expect(sections.map(({ order }) => order)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test("Pine Court has a title and 11 sections", () => {
  const { title, sections } = annexHouseRules("pine-court");
  expect(title).toBe("Pine Court Residences — Guest Guide and Rules");
  expect(sections).toHaveLength(11);
  expect(findSection(sections, "Money")?.text).toMatch(/^We do not hold a deposit[^]*arrival\.$/);
});

describe("parseHouseRules", () => {
  test("a document with only a title is one section with the name of the title", () => {
    expect(parseHouseRules("# Short rules\n\nNo smoking.\n")).toEqual({
      title: "Short rules",
      intro: "",
      sections: [{ name: "Short rules", order: 0, text: "No smoking." }],
    });
  });

  // The README names this limit. A change of it is a decision, not a side effect.
  test("text between the title and the first section is not in the rules", () => {
    const rules = parseHouseRules("Draft 2\n\n# T\n\nNo parties.\n\n## Pool\n\nOpen.\n");
    // Only the guest pages show it. The text above the title is not a part of it.
    expect(rules?.intro).toBe("No parties.");
    expect(rules?.sections).toEqual([{ name: "Pool", order: 0, text: "Open." }]);
  });

  test("a deeper heading stays in its section, because it can hold an exception", () => {
    const pool = "Open each day.\n\n### Exceptions\n\nClosed on Mondays.";
    const rules = parseHouseRules(`# T\n\n## Pool\n\n${pool}\n\n## Cars\n\nPay.\n`);
    expect(rules?.sections).toEqual([
      { name: "Pool", order: 0, text: pool },
      { name: "Cars", order: 1, text: "Pay." },
    ]);
  });

  test("the first heading after the title gives the level of the sections", () => {
    const rules = parseHouseRules("# Oak House\n# Pets\nNo pets.\n# Cars\nPay.\n## Vans\nNo.\n");
    expect(rules?.title).toBe("Oak House");
    expect(rules?.sections.map(({ name }) => name)).toEqual(["Pets", "Cars"]);
  });

  test("a heading above the section level also starts a section", () => {
    const rules = parseHouseRules("# T\n### Pool\nOpen.\n## Cars\nPay.\n### Vans\nNo.\n");
    expect(rules?.sections.map(({ name }) => name)).toEqual(["Pool", "Cars", "Vans"]);
  });

  test("a heading with no text below it is not a section", () => {
    const rules = parseHouseRules("# T\n## Welcome\n## Cars\nPay.\n");
    expect(rules?.sections.map(({ name }) => name)).toEqual(["Cars"]);
  });

  test("the title is the first heading of level 1, or the first heading", () => {
    const names = (markdown: string) => {
      const rules = parseHouseRules(markdown)!;
      return [rules.title, ...rules.sections.map(({ name }) => name)];
    };
    expect(names("## Note\nRead this.\n# Oak House\n## Pets\nNo.")).toEqual([
      "Oak House",
      "Note",
      "Pets",
    ]);
    expect(names("## Pets\nNo.\n## Cars\nPay.")).toEqual(["Pets", "Pets", "Cars"]);
  });

  test("two sections with the same heading get different names", () => {
    const rules = parseHouseRules("# T\n## Fees\nOne.\n## Fees\nTwo.\n");
    expect(rules?.sections.map(({ name }) => name)).toEqual(["Fees", "Fees (2)"]);
  });

  test("many sections with the same heading need linear time", () => {
    const start = cpuMs();
    const rules = parseHouseRules(`# T\n${"## Fees\nx\n".repeat(20_000)}`);
    expect(rules?.sections.at(-1)?.name).toBe("Fees (20000)");
    expect(cpuMs() - start).toBeLessThan(1500);
  });

  test("a line with # in a code block is not a heading", () => {
    const rules = parseHouseRules("# T\n## Wi-Fi\n```\n# not a heading\n```\n");
    expect(rules?.sections).toHaveLength(1);
  });

  test.each([
    ["## Cars ##", "Cars"],
    ["## Cars   ", "Cars"],
    ["   ##\tCars #", "Cars"],
    ["## Room C#", "Room C#"],
    ["## **Cars** and `bikes`", "Cars and bikes"],
  ])("the heading %j has the name %j", (line, name) => {
    expect(parseHouseRules(`# T\n${line}\nText.\n`)?.sections[0]?.name).toBe(name);
  });

  test.each(["##Cars", "    ## Cars", "####### Cars", "##", "## ##"])(
    "%j is not a heading",
    (line) => {
      expect(parseHouseRules(`# T\n${line}\nText.\n`)?.sections[0]?.name).toBe("T");
    },
  );

  test("a long line needs linear time", () => {
    const start = cpuMs();
    for (const filler of [" ", "\t", "#", " #", "# "]) {
      const line = `# a${filler.repeat(20_000)}x`;
      expect(parseHouseRules(`${line}\nText.`)?.sections).toHaveLength(1);
    }
    expect(cpuMs() - start).toBeLessThan(500);
  });

  test("a document with no heading or no text gives null", () => {
    expect(parseHouseRules("Just text.")).toBeNull();
    expect(parseHouseRules("# Only a title")).toBeNull();
  });
});

test("findSection ignores case and heading marks", () => {
  const { sections } = annexHouseRules("harbor-lofts");
  expect(findSection(sections, "## parking")?.name).toBe("Parking");
  expect(findSection(sections, "Pool")).toBeUndefined();
});
