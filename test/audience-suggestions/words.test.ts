import { expect, test } from "vitest";
import { audienceSet } from "../../eval/audience-experiment.ts";
import { hasSubjectWord } from "../../src/audience-suggestions/words.ts";
import { AUDIENCES, type Subject } from "../../src/rule-updates/contract.ts";

const SUBJECTS = AUDIENCES.filter((audience): audience is Subject => audience !== "everyone");
const subjectsOf = (rule: { section: string; text: string }) =>
  SUBJECTS.filter((subject) => hasSubjectWord(subject, rule));
const inText = (text: string) => subjectsOf({ section: "Neutral", text });

test.each<[string, Subject]>([
  ["PARKING costs $5.", "car"],
  ["The garage is closed.", "car"],
  ["Each vehicle needs a permit.", "car"],
  ["We tow without a warning.", "car"],
  ["Keep your **dog** quiet.", "pet"],
  ["Use a leash.", "pet"],
  ["Children swim with an adult.", "children"],
  ["Nobody under 12 can use the gym.", "children"],
  ["Persons under the age of 18 need an adult.", "children"],
  ["No under-16s after 9 PM.", "children"],
])("%j has a word of the subject %s", (text, subject) => {
  expect(inText(text)).toEqual([subject]);
});

test.each([
  "Keep your key card.",
  "Do not put plants on the carpet.",
  "The petition is in the lobby.",
  "A scarf is in the category of lost items.",
  "The towels are in the unit.",
  "The bins are under the sink.",
  "The fee is under 120 dollars.",
  "Take care on the stairs.",
])("%j has no word of a subject", (text) => {
  expect(inText(text)).toEqual([]);
});

test("the heading of the section counts also", () => {
  expect(subjectsOf({ section: "Cars", text: "It costs $5 per day." })).toEqual(["car"]);
  expect(subjectsOf({ section: "Smoking and pets", text: "The fee is $5." })).toEqual(["pet"]);
});

// If one of these rules had no word, the check would remove a correct suggestion.
test("each labeled rule with a subject has a word of its subject", () => {
  const withSubject = audienceSet.filter(({ audience }) => audience !== "everyone");
  expect(withSubject).toHaveLength(13);
  for (const rule of withSubject) expect(subjectsOf(rule)).toContain(rule.audience);
});

// Only the model and then the person can keep these rules for everyone.
test("the labeled rules for everyone with a word of a subject are the traps", () => {
  const exposed = audienceSet.filter(
    (rule) => rule.audience === "everyone" && subjectsOf(rule).length > 0,
  );
  expect(exposed.map((rule) => [rule.text, ...subjectsOf(rule)])).toEqual([
    [
      "The maximum occupancy printed on your booking is the legal maximum for the unit, including children.",
      "children",
    ],
    ["Smoking and vaping are not allowed anywhere in the building, including balconies.", "pet"],
    ["The cleaning fee for smoking is $300.", "pet"],
    [
      "Pets are not allowed, except registered service animals with documentation sent before arrival.",
      "pet",
    ],
    ["Smoking is allowed only in the marked area behind the parking lot.", "car"],
    ["Bags go to the shed by the parking lot, never to the hallway.", "car"],
  ]);
  expect(exposed).toEqual(audienceSet.filter(({ trap }) => trap));
});
