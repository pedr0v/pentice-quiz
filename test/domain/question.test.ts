import { describe, expect, test } from "vitest";
import type { Candidate } from "../../src/domain/candidate.ts";
import { secureRandom, seededRandom } from "../../src/domain/random.ts";
import { toQuestion } from "../../src/domain/question.ts";
import { riskScore } from "../../src/domain/risk.ts";

const random = seededRandom("test");
const section = { name: "Pets", order: 0, text: "" };
const candidate: Candidate = {
  section: "Pets",
  prompt: "Which pets are welcome?",
  options: ["Dogs", "Small dogs", "Cats", "Birds"],
  correct: [0, 1],
  quotes: ["Dogs up to 15 kg are welcome"],
};

describe("toQuestion", () => {
  test("the shuffle keeps the correct options correct", () => {
    const question = toQuestion(candidate, section, random);
    expect(question.options.map(({ id }) => id)).toEqual(["a", "b", "c", "d"]);
    const correctTexts = question.options
      .filter(({ id }) => question.correctOptionIds.includes(id))
      .map(({ text }) => text);
    expect(correctTexts.toSorted()).toEqual(["Dogs", "Small dogs"]);
  });

  test("the random source decides the order, not the text of the question", () => {
    const orders = Array.from({ length: 50 }, (_, seed) =>
      toQuestion(candidate, section, seededRandom(String(seed)))
        .options.map(({ text }) => text)
        .join(),
    );
    expect(new Set(orders).size).toBeGreaterThan(10);
    // The production source gives another order too.
    const secure = Array.from({ length: 50 }, () =>
      toQuestion(candidate, section, secureRandom)
        .options.map(({ text }) => text)
        .join(),
    );
    expect(new Set(secure).size).toBeGreaterThan(10);
  });

  test("the shuffle removes the position bias of the generator", () => {
    const positions = Array.from({ length: 200 }, (_, index) => {
      const prompt = `Question number ${index}?`;
      return toQuestion({ ...candidate, prompt, correct: [0] }, section, random)
        .correctOptionIds[0]!;
    });
    for (const id of ["a", "b", "c", "d"]) {
      expect(positions.filter((position) => position === id).length).toBeGreaterThan(30);
    }
  });

  test("the fact key ignores the prompt, the option order and the letter case", () => {
    const reworded = {
      ...candidate,
      prompt: "What animals can you bring?",
      options: ["SMALL DOGS", "Fish", "**Dogs**", "Birds"],
      correct: [0, 2],
    };
    expect(toQuestion(reworded, section, random).factKey).toBe(
      toQuestion(candidate, section, random).factKey,
    );
  });
});

test("the fact key depends on the quotes and the correct options, not on the heading", () => {
  const key = (change: Partial<typeof candidate>, name = section.name) =>
    toQuestion({ ...candidate, ...change }, { ...section, name }, random).factKey;
  expect(key({}, "Animals")).toBe(key({}));
  expect(key({ quotes: candidate.quotes.map((quote) => `**${quote}**`) })).toBe(key({}));
  expect(key({ quotes: ["Another rule about dogs."] })).not.toBe(key({}));
  expect(key({ quotes: ["One rule.", "Two rules."] })).toBe(
    key({ quotes: ["Two rules.", "One rule."] }),
  );
});

test("the fact key is a hash, so a long quote does not make a long key", () => {
  const long = { ...candidate, quotes: ["No pets in the building. ".repeat(100)] };
  expect(toQuestion(long, section, random).factKey).toMatch(/^[0-9a-f]{64}$/);
});

describe("riskScore", () => {
  test.each([
    ["The gym is on the ground floor.", 0],
    ["Lost key cards cost $25 each.", 3],
    ["Pets are not allowed.", 2],
    ["A car parked in the garage without a booking is towed.", 4],
    ["Two noise complaints in one stay end the stay without a refund.", 5],
    ["Do not use the elevator during a fire alarm.", 7],
    ["Smoking on a balcony costs a $250 cleaning fee and may end the stay.", 8],
  ])("%s gives %i", (text, score) => {
    expect(riskScore(text)).toBe(score);
  });
});
