import { describe, expect, test } from "vitest";
import {
  countDisagreements,
  createConfirm,
  hasConfirmations,
  parseConfirm,
} from "../../eval/confirm.ts";
import { createReview, parseReview } from "../../eval/review.ts";
import { fillReview, reviewEntry } from "../support/review-entries.ts";

const { index, text: review } = createReview("Pipeline, today", null, "seed", [
  reviewEntry("When do they start?"),
  reviewEntry("When is it quiet?"),
  reviewEntry("At what time?"),
  reviewEntry("From when?"),
]);
// Entry 0 agrees. Entry 3 has no set, so it is no disagreement.
const labeled = parseReview(
  fillReview(review, [
    ["a", "ok"],
    ["b, c", "ok"],
    ["none", "poor"],
    ["unclear", ""],
  ]),
  index,
);
const confirm = createConfirm(index, labeled);
const ids = [...confirm.matchAll(/^### (.*)$/gm)].map(([, id]) => id!);
const fill = (words: string[], text = confirm) => {
  const rest = [...words];
  return text.replace(/^confirm:$/gm, () => `confirm: ${rest.shift()}`.trimEnd());
};
const labelsOf = (text: string) => parseConfirm(text, labeled).entries.map(({ label }) => label);

test("the second file has only the disagreements, with both answers and the verdict", () => {
  const rejected = { ...labeled[1]!, verifier: "rejected" as const, reason: 'It supports\n"9 PM"' };
  const text = createConfirm(index, [labeled[0]!, rejected]);
  expect(text.match(/^### /gm)).toHaveLength(1);
  expect(text).toContain(
    [
      "> - They end at 8:00 AM.",
      `prompt: ${rejected.question.prompt}`,
      "a. 10:00 PM",
      "b. 11:00 PM",
      "c. 9:00 PM",
      "d. 8:00 PM",
      "stored answer: a",
      "your answer: b, c",
      "quote: Quiet hours start at 10:00 PM.",
      'verifier: rejected. It supports "9 PM"',
      "confirm:",
    ].join("\n"),
  );
  expect(countDisagreements(labeled)).toBe(2);
  expect(ids).toHaveLength(2);
  expect(confirm).toContain("your answer: none");
  expect(confirm).toContain("verifier: accepted\n");
});

test("`mine` gives the quality as the label, and `wrong` keeps the label", () => {
  expect(labeled.map(({ label }) => label)).toEqual(["ok", "wrong", "wrong", "poor"]);
  expect(labelsOf(fill(["wrong", "wrong"]))).toEqual(["ok", "wrong", "wrong", "poor"]);
  expect(labelsOf(fill(["mine", "wrong"]))).toEqual(["ok", "ok", "wrong", "poor"]);
  expect(labelsOf(fill(["mine", "mine"]))).toEqual(["ok", "ok", "poor", "poor"]);
  expect(parseConfirm(fill(["mine", "wrong"]), labeled).changed).toBe(1);
  expect(parseConfirm(fill(["mine", "mine"]), labeled).changed).toBe(2);
});

test("a file without a word is not filled", () => {
  expect(hasConfirmations(confirm)).toBe(false);
  expect(hasConfirmations("")).toBe(false);
  expect(hasConfirmations(fill(["", "mine"]))).toBe(true);
});

describe("the parser names the entry", () => {
  test("without a value or with an unknown one", () => {
    expect(() => parseConfirm(fill(["", "yes"]), labeled)).toThrow(
      `Entry ${ids[0]}: confirm is missing. Use wrong or mine.\n` +
        `Entry ${ids[1]}: unknown value "yes". Use wrong or mine.`,
    );
  });

  test("that is changed or removed", () => {
    const filled = fill(["mine", "wrong"]);
    expect(() =>
      parseConfirm(filled.replace("your answer: b, c", "your answer: a"), labeled),
    ).toThrow(`Entry ${ids[0]}: its text changed.`);
    const removed = filled.slice(0, filled.indexOf(`### ${ids[1]}`));
    expect(() => parseConfirm(removed, labeled)).toThrow(
      `Entry ${ids[1]}: it is missing in the file.`,
    );
  });

  test("if the first file changed after the second step", () => {
    const filled = fill(["mine", "wrong"]);
    const relabeled = (first: string) =>
      parseReview(
        fillReview(review, [
          ["a", "ok"],
          [first, "ok"],
          ["none", "poor"],
          ["unclear", ""],
        ]),
        index,
      );
    // Another wrong answer, and an answer that is now the stored one
    expect(() => parseConfirm(filled, relabeled("d"))).toThrow(
      new RegExp(`^Entry ${ids[0]}: the eval has no entry with this ID.\nEntry .*: it is missing`),
    );
    expect(() => parseConfirm(filled, relabeled("a"))).toThrow(
      `Entry ${ids[0]}: the eval has no entry with this ID.`,
    );
  });
});
