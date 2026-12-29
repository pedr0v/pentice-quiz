import { describe, expect, test } from "vitest";
import { annexHouseRules } from "../../eval/sets.ts";
import { findSection, parseHouseRules } from "../../src/domain/house-rules.ts";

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
      sections: [{ name: "Short rules", order: 0, text: "No smoking." }],
    });
  });

  test("a deeper heading starts its own section, and an empty parent is not a section", () => {
    const rules = parseHouseRules("# T\n## Cars\n### Garage\nBook a spot.\n### Street\nPay.\n");
    expect(rules?.sections.map(({ name }) => name)).toEqual(["Garage", "Street"]);
  });

  test("two sections with the same heading get different names", () => {
    const rules = parseHouseRules("# T\n## Fees\nOne.\n## Fees\nTwo.\n");
    expect(rules?.sections.map(({ name }) => name)).toEqual(["Fees", "Fees (2)"]);
  });

  test("a line with # in a code block is not a heading", () => {
    const rules = parseHouseRules("# T\n## Wi-Fi\n```\n# not a heading\n```\n");
    expect(rules?.sections).toHaveLength(1);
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
