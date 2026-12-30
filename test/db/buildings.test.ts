import { expect, test } from "vitest";
import { saveHouseRules } from "../../src/db/buildings.ts";
import { openDatabase } from "../../src/db/database.ts";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import { NOW } from "../support/fixtures.ts";
import { cpuMs } from "../support/cpu-time.ts";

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
  ["Pine Court Residences — Guest Guide and Rules", "Pine Court Residences"],
  ["Alder Yard Hostel: House Rules", "Alder Yard Hostel"],
  ["Alder Yard Hostel, house rules", "Alder Yard Hostel"],
  ["Alder Yard Hostel–House Rules", "Alder Yard Hostel"],
  ["Alder Yard Hostel- House Rules", "Alder Yard Hostel"],
  ["House Rules — Alder Yard Hostel", "Alder Yard Hostel"],
  ["HOUSE RULES: Alder Yard Hostel", "Alder Yard Hostel"],
  ["House Rules, Alder Yard Hostel", "Alder Yard Hostel"],
  // After "of" and "for", the text can also be a group of persons.
  ["House Rules of Alder Yard Hostel", "House Rules of Alder Yard Hostel"],
  ["House Rules for Guests", "House Rules for Guests"],
  ["House Rules", "House Rules"],
  ["House Rules:", "House Rules:"],
  ["House Rules: 2026", "House Rules: 2026"],
  ["House Rules — 2026", "House Rules — 2026"],
  ["2026 - House Rules", "2026 - House Rules"],
  ["— House Rules", "— House Rules"],
  ["房屋: House Rules", "房屋"],
  ["Coach-House Rules", "Coach-House Rules"],
  ["The Open House Rules Hotel", "The Open House Rules Hotel"],
  ["Twenty-One House", "Twenty-One House"],
])("the title %j gives the name %j", (title, name) => {
  expect(register(title).name).toBe(name);
});

test.each([
  ["Alder Yard Hostel: House Rules", "alder-yard-hostel"],
  ["Harbor Lofts — House Rules", "harbor-lofts"],
  ["Pine Court Residences — Guest Guide and Rules", "pine-court-residences"],
])("the title %j gives the slug %j", (title, slug) => {
  expect(register(title).slug).toBe(slug);
});

test("a long title needs linear time", () => {
  const start = cpuMs();
  register(`A${" ".repeat(100_000)}B`);
  expect(cpuMs() - start).toBeLessThan(500);
});
