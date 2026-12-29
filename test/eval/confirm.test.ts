import { describe, expect, test } from "vitest";
import { countDisagreements, createConfirm, parseConfirm } from "../../eval/confirm.ts";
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
const problemsOf = (text: string, entries = labeled) => {
  try {
    parseConfirm(text, entries);
  } catch (error) {
    return (error as Error).message.split("\n");
  }
  return [];
};
const labelsOf = (text: string) => parseConfirm(text, labeled).entries.map(({ label }) => label);

test("the second file has only the disagreements, with both answers and no verdict", () => {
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
      "confirm:",
    ].join("\n"),
  );
  expect(countDisagreements(labeled)).toBe(2);
  expect(ids).toHaveLength(2);
  expect(confirm).toContain("your answer: none");
  // A person who sees the verdict tends to agree with it.
  expect(text).toBe(createConfirm(index, [labeled[0]!, labeled[1]!]));
});

test("`mine` gives the quality as the label, and `wrong` keeps the label", () => {
  expect(labeled.map(({ label }) => label)).toEqual(["ok", "wrong", "wrong", "poor"]);
  expect(labelsOf(fill(["wrong", "wrong"]))).toEqual(["ok", "wrong", "wrong", "poor"]);
  expect(labelsOf(fill(["mine", "wrong"]))).toEqual(["ok", "ok", "wrong", "poor"]);
  expect(labelsOf(fill(["mine", "mine"]))).toEqual(["ok", "ok", "poor", "poor"]);
  expect(parseConfirm(fill(["mine", "wrong"]), labeled).changed).toBe(1);
  expect(parseConfirm(fill(["mine", "mine"]), labeled).changed).toBe(2);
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
    ).toThrow(`Entry ${ids[0]}: the eval cannot read the line "your answer: a".`);
    const removed = filled.slice(0, filled.indexOf(`### ${ids[1]}`));
    expect(() => parseConfirm(removed, labeled)).toThrow(
      `Entry ${ids[1]}: it is missing in the file.`,
    );
  });

  test.each([
    ["Confirm: mine", ["Confirm: mine"]],
    [" confirm: mine", [" confirm: mine"]],
    ["confirm:\nmine", ["mine"]],
    ["confirm:\n  mine\n  I read 9 PM", ["  mine", "  I read 9 PM"]],
  ])("and each line that it cannot read, with %j", (written, lines) => {
    expect(problemsOf(fill(["wrong", "wrong"]).replace("confirm: wrong", written))).toEqual(
      lines.map(
        (line) =>
          `Entry ${ids[0]}: the eval cannot read the line "${line}". Write only after confirm.`,
      ),
    );
  });
});

describe("a change of the review file after the first step", () => {
  const relabel = (position: number, answer: [string, string]) => {
    const answers: [string, string][] = [
      ["a", "ok"],
      ["b, c", "ok"],
      ["none", "poor"],
      ["unclear", ""],
    ];
    answers[position] = answer;
    return parseReview(fillReview(review, answers), index);
  };

  test.each([
    ["another wrong answer", 1, ["d", "ok"]],
    ["the stored answer", 1, ["a", "ok"]],
    ["another quality", 1, ["b, c", "poor"]],
    ["the answer `unclear`", 2, ["unclear", "poor"]],
    ["another quality of an entry without a disagreement", 0, ["a", "poor"]],
    ["a new disagreement", 0, ["b", "ok"]],
    ["an answer in place of `unclear`", 3, ["a", "poor"]],
  ] as [string, number, [string, string]][])("is an error, with %s", (_, position, answer) => {
    expect(problemsOf(fill(["mine", "wrong"]), relabel(position, answer))).toEqual([
      `Entry ${labeled[position]!.id}: its answer in the review file changed after the first step.`,
    ]);
  });

  test("cannot stay hidden in a file without the line of the answers", () => {
    const text = fill(["mine", "wrong"]).replace(/^answers: .*$/m, "");
    expect(problemsOf(text)).toEqual(['The line "answers:" is missing.']);
  });
});
