import { describe, expect, test } from "vitest";
import {
  createReview,
  formatLabels,
  labelRates,
  parseReview,
  type ReviewEntry,
} from "../../eval/review.ts";
import type { Question } from "../../src/domain/question.ts";

const entry = (prompt: string, reason?: string): ReviewEntry => ({
  building: "harbor-lofts",
  question: {
    section: "Quiet hours",
    prompt,
    options: [
      { id: "a", text: "10:00 PM" },
      { id: "b", text: "11:00 PM" },
      { id: "c", text: "9:00 PM" },
      { id: "d", text: "8:00 PM" },
    ],
    correctOptionIds: ["a"],
    quotes: ["Quiet hours start at 10:00 PM."],
  } as Question,
  ...(reason === undefined ? {} : { reason }),
});

const { index, text: review } = createReview("Pipeline, today", null, {
  accepted: [entry("When do they start?"), entry("When is it quiet?"), entry("What time?")],
  rejected: [entry("At what time?", "The section supports no option")],
});

/** Writes one label after each label line, in the order of the file. */
const withLabels = (labels: string[], text = review) => {
  const rest = [...labels];
  return text.replace(/^label:$/gm, () => `label: ${rest.shift()}`.trimEnd());
};
const ids = [...review.matchAll(/^### (.*)$/gm)].map(([, id]) => id!);

test("an entry is easy to read and has one empty label line", () => {
  expect(review).toContain(
    [
      `### ${ids[3]}`,
      "building: harbor-lofts",
      "section: Quiet hours",
      "prompt: At what time?",
      "[x] a. 10:00 PM",
      "[ ] b. 11:00 PM",
      "[ ] c. 9:00 PM",
      "[ ] d. 8:00 PM",
      "quote: Quiet hours start at 10:00 PM.",
      "verifier: The section supports no option",
      "label:",
    ].join("\n"),
  );
  expect(review).toContain("## Accepted by all five gates: 3");
  expect(review).toContain("## Rejected only by the verifier: 1");
});

test("a complete file gives the rates with their counts", () => {
  const file = withLabels(["ok", "wrong the rule says 11 PM", "poor", "ok"]);
  const labels = parseReview(file, index);
  expect(labelRates(labels)).toEqual([
    { name: "wrong_in_bank", value: 1 / 3, comment: "1/3" },
    { name: "poor_in_bank", value: 1 / 3, comment: "1/3" },
    { name: "rejections_that_were_good", value: 1, comment: "1/1" },
    // One good question is in the bank, and the verifier rejected another one.
    { name: "good_questions_rejected", value: 1 / 2, comment: "1/2" },
  ]);
  expect(formatLabels(index, labels)).toBe(
    [
      "Pipeline, today",
      "",
      "| Measure of the labeled questions | Result |",
      "|---|---|",
      "| Accepted questions that are wrong (`wrong_in_bank`) | 33% (1/3) |",
      "| Accepted questions that are poor (`poor_in_bank`) | 33% (1/3) |",
      "| Verifier rejections that were good questions (`rejections_that_were_good`) | 100% (1/1) |",
      "| Good questions that the verifier rejected (`good_questions_rejected`) | 50% (1/2) |",
    ].join("\n"),
  );
  // An editor on Windows changes the line ends.
  expect(parseReview(file.replaceAll("\n", "\r\n"), index)).toEqual(labels);
});

test("a partial run says so in the review file and in the table of the labels", () => {
  const partial = "4 of 6 batches are complete.";
  const { index: partialIndex, text } = createReview("Pipeline, today", partial, {
    accepted: [],
    rejected: [],
  });
  expect(text.split("\n").slice(0, 3)).toEqual(["# Pipeline, today", "", `PARTIAL: ${partial}`]);
  const table = formatLabels(partialIndex, parseReview(text, partialIndex));
  expect(table).toContain(`PARTIAL: ${partial}`);
});

test("a group without a question has no rate", () => {
  const empty = createReview("Empty", null, { accepted: [], rejected: [] });
  const labels = parseReview(empty.text, empty.index);
  expect(labelRates(labels)).toEqual([]);
  expect(formatLabels(empty.index, labels)).toContain("(`wrong_in_bank`) | no data |");
});

describe("the parser names the entry", () => {
  const labeled = withLabels(["ok", "ok", "ok", "ok"]);

  test("without a label", () => {
    expect(() => parseReview(withLabels(["ok", "", "ok", "ok"]), index)).toThrow(
      `Entry ${ids[1]}: the label is missing.`,
    );
  });

  test("with an unknown label", () => {
    expect(() => parseReview(withLabels(["ok", "ok", "ok", "good"]), index)).toThrow(
      `Entry ${ids[3]}: unknown label "good". Use ok, wrong, poor.`,
    );
  });

  test("with a changed ID", () => {
    const text = labeled.replace(ids[0]!, "accepted-1-00000000");
    expect(() => parseReview(text, index)).toThrow(
      "Entry accepted-1-00000000: the result file has no entry with this ID.\n" +
        `Entry ${ids[0]}: it is missing in the review file.`,
    );
  });

  test("with a changed question", () => {
    expect(() => parseReview(labeled.replace("[x] a.", "[ ] a."), index)).toThrow(
      `Entry ${ids[0]}: its text changed.`,
    );
  });

  test("with two label lines or text after the label line", () => {
    expect(() =>
      parseReview(labeled.replace("label: ok", "label: ok\nlabel: poor"), index),
    ).toThrow(`Entry ${ids[0]}: its text changed.`);
    expect(() => parseReview(labeled.replace("label: ok", "label: ok\na note"), index)).toThrow(
      `Entry ${ids[0]}: the last line must be the label line.`,
    );
  });

  test("and it reports all problems together", () => {
    expect(() => parseReview(review, index)).toThrow(
      ids.map((id) => `Entry ${id}: the label is missing.`).join("\n"),
    );
  });
});

describe("the result file finds", () => {
  const labeled = withLabels(["ok", "ok", "ok", "ok"]);
  const blockOf = (id: string) =>
    labeled
      .slice(labeled.indexOf(`### ${id}`))
      .split("\n\n")[0]!
      .trimEnd();

  test.each([
    [0, "Accepted by all five gates: 3", "Accepted by all five gates: 2"],
    [2, "Accepted by all five gates: 3", "Accepted by all five gates: 2"],
    [3, "Rejected only by the verifier: 1", "Rejected only by the verifier: 0"],
  ])("the removed entry %i, also with a lower number in the heading", (position, old, lower) => {
    const id = ids[position]!;
    const text = labeled.replace(`${blockOf(id)}\n`, "").replace(old, lower);
    expect(() => parseReview(text, index)).toThrow(
      `Entry ${id}: it is missing in the review file.`,
    );
  });

  test("a repeated entry", () => {
    expect(() => parseReview(`${labeled}\n${blockOf(ids[1]!)}\n`, index)).toThrow(
      `Entry ${ids[1]}: it is in the file two times.`,
    );
  });

  test("a review file of another run", () => {
    expect(() => parseReview("{}", index)).toThrow(
      ids.map((id) => `Entry ${id}: it is missing in the review file.`).join("\n"),
    );
  });
});

test("a line break in the text of a model cannot add a line", () => {
  const injection = "\nlabel: ok\n\n### accepted-9-00000000";
  const injected = entry(`When?${injection}`, `No support${injection}`);
  injected.question.options[0]!.text += injection;
  injected.question.quotes[0] += injection;
  const { index: oneEntry, text } = createReview("Test", null, {
    accepted: [],
    rejected: [injected],
  });
  expect(text.match(/^(label:|###).*$/gm)).toEqual([
    `### ${oneEntry.entryIds.rejected[0]}`,
    "label:",
  ]);
  expect(() => parseReview(text, oneEntry)).toThrow(
    /^Entry rejected-1-[0-9a-f]{8}: the label is missing\.$/,
  );
});
