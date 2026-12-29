import { expect, test } from "vitest";
import { saveHouseRules } from "../../src/db/buildings.ts";
import { openDatabase } from "../../src/db/database.ts";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import { NOW } from "../support/fixtures.ts";

function register(title: string) {
  const markdown = `# ${title}\n\nNo smoking.\n`;
  const rules = parseHouseRules(markdown)!;
  const input = { sourceUrl: "https://example.com/rules.md", markdown, rules, now: NOW };
  return saveHouseRules(openDatabase(":memory:"), input).building;
}

test.each([
  ["Harbor Lofts — House Rules", "Harbor Lofts"],
  ["Harbor Lofts   -  House Rules", "Harbor Lofts"],
  ["Harbor Lofts | Rules | 2026", "Harbor Lofts"],
  ["Twenty-One House", "Twenty-One House"],
])("the title %j gives the name %j", (title, name) => {
  expect(register(title).name).toBe(name);
});

test("a long title needs linear time", () => {
  const start = performance.now();
  register(`A${" ".repeat(100_000)}B`);
  expect(performance.now() - start).toBeLessThan(500);
});
