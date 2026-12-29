import { describe, expect, test } from "vitest";
import {
  formatLabels,
  formatReview,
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

const review = formatReview("Pipeline, today", {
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

test("a complete file gives the three rates with their counts", () => {
  const file = withLabels(["ok", "wrong the rule says 11 PM", "poor", "ok"]);
  const parsed = parseReview(file);
  expect(labelRates(parsed.labels)).toEqual([
    { name: "wrong_in_bank", value: 1 / 3, comment: "1/3" },
    { name: "poor_in_bank", value: 1 / 3, comment: "1/3" },
    { name: "good_rejected_by_verifier", value: 1, comment: "1/1" },
  ]);
  expect(formatLabels(parsed)).toBe(
    [
      "Pipeline, today",
      "",
      "| Measure of the labeled questions | Result |",
      "|---|---|",
      "| Wrong questions in the bank (`wrong_in_bank`) | 33% (1/3) |",
      "| Poor questions in the bank (`poor_in_bank`) | 33% (1/3) |",
      "| Good questions that the verifier rejected (`good_rejected_by_verifier`) | 100% (1/1) |",
    ].join("\n"),
  );
  // An editor on Windows changes the line ends.
  expect(parseReview(file.replaceAll("\n", "\r\n"))).toEqual(parsed);
});

test("a group without a question has no rate", () => {
  const parsed = parseReview(formatReview("Empty", { accepted: [], rejected: [] }));
  expect(labelRates(parsed.labels)).toEqual([]);
  expect(formatLabels(parsed)).toContain("(`wrong_in_bank`) | no data |");
});

describe("the parser names the entry", () => {
  const labeled = withLabels(["ok", "ok", "ok", "ok"]);

  test("without a label", () => {
    expect(() => parseReview(withLabels(["ok", "", "ok", "ok"]))).toThrow(
      `Entry ${ids[1]}: the label is missing.`,
    );
  });

  test("with an unknown label", () => {
    expect(() => parseReview(withLabels(["ok", "ok", "ok", "good"]))).toThrow(
      `Entry ${ids[3]}: unknown label "good". Use ok, wrong, poor.`,
    );
  });

  test("with a changed ID", () => {
    expect(() => parseReview(labeled.replace(ids[0]!, "accepted-1-00000000"))).toThrow(
      `Entry accepted-1-00000000: the ID, the text or the position changed. The expected ID is ${ids[0]}.`,
    );
  });

  test("with a changed question", () => {
    expect(() => parseReview(labeled.replace("[x] a.", "[ ] a."))).toThrow(
      `Entry ${ids[0]}: the ID`,
    );
  });

  test("with two label lines or text after the label line", () => {
    expect(() => parseReview(labeled.replace("label: ok", "label: ok\nlabel: poor"))).toThrow(
      `Entry ${ids[0]}: the ID`,
    );
    expect(() => parseReview(labeled.replace("label: ok", "label: ok\na note"))).toThrow(
      `Entry ${ids[0]}: the last line must be the label line.`,
    );
  });

  test("and it reports all problems together", () => {
    expect(() => parseReview(review)).toThrow(
      ids.map((id) => `Entry ${id}: the label is missing.`).join("\n"),
    );
  });
});

test("a removed entry or another file is an error", () => {
  const labeled = withLabels(["ok", "ok", "ok", "ok"]);
  const last = labeled.slice(labeled.indexOf(`### ${ids[3]}`));
  expect(() => parseReview(labeled.replace(last, ""))).toThrow(
    'The group "Rejected only by the verifier" has 0 entries, but its heading says 1.',
  );
  expect(() => parseReview("{}")).toThrow('The group "Accepted by all five gates" is missing.');
  expect(() => parseReview("# Title\n\n## Another file\n")).toThrow(
    'not correct: "## Another file"',
  );
});

test("a line break in the text of a model cannot add a label line", () => {
  const injected = entry("When?\nlabel: ok\n\n### accepted-9-00000000");
  const text = formatReview("Test", { accepted: [injected], rejected: [] });
  expect(() => parseReview(text)).toThrow(/^Entry accepted-1-[0-9a-f]{8}: the label is missing\.$/);
});
