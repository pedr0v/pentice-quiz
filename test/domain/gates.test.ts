import { describe, expect, test } from "vitest";
import { annexHouseRules } from "../../eval/sets.ts";
import { checkGrounding, checkNumbers } from "../../src/domain/gates.ts";
import { findSection } from "../../src/domain/house-rules.ts";
import { extractNumberTokens } from "../../src/domain/numbers.ts";
import { normalizeText } from "../../src/domain/text.ts";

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
    ["two hours", ["2"]],
    ["a twenty-four hour desk", ["24"]],
    ["three hundred steps", ["300"]],
    ["2.0 m", ["2"]],
    ["15kg", ["15"]],
    ["level B1", ["1"]],
    ["No one may use the pool", []],
    ["Never in the chute", []],
  ])("%s", (text, tokens) => {
    expect([...extractNumberTokens(text)]).toEqual(tokens);
  });
});

const check = (option: string, quote: string) =>
  checkNumbers({ options: [option, "x", "y", "z"], correct: [0], quotes: [quote] });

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

  test("only the correct options need support", () => {
    const quotes = ["Lost key cards cost **$25** each."];
    expect(
      checkNumbers({ options: ["$25", "$30", "$35", "$40"], correct: [0], quotes }),
    ).toBeNull();
  });
});

describe("checkGrounding", () => {
  const parking = findSection(annexHouseRules("harbor-lofts").sections, "Parking")!;

  test("a quote across a line wrap, with no Markdown marks, is grounded", () => {
    const quote = "A spot must be booked in advance and costs $18 per night";
    expect(checkGrounding({ quotes: [quote] }, parking)).toBeNull();
  });

  test("one quote that is not verbatim fails the question", () => {
    const quotes = [
      "Vehicles taller than 2.0 m do not fit",
      "Vehicles taller than 3.0 m do not fit",
    ];
    expect(checkGrounding({ quotes }, parking)).toContain("3.0 m");
  });
});
