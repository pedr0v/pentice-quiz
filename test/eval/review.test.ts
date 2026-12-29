import { describe, expect, test } from "vitest";
import { createReview, parseReview, type ReviewEntry } from "../../eval/review.ts";
import { answersOf, fillReview, reviewEntry } from "../support/review-entries.ts";

const entries: ReviewEntry[] = [
  reviewEntry("When do they start?"),
  reviewEntry("When is it quiet?"),
  reviewEntry("At what time?", { verifier: "rejected", reason: "The section supports no option" }),
  reviewEntry("From when?", { verifier: "no answer", reason: "Timeout after 20 ms" }),
];
const { index, text: review } = createReview("Pipeline, today", null, "seed", entries);
const ids = index.entries.map(({ id }) => id);

const fill = (answers: [string, string][], text = review) => fillReview(text, answers);
const good: [string, string] = ["a", "ok"];
const filled = fill([good, good, good, good]);
const labelsOf = (text: string) => parseReview(text, index).map(({ label }) => label);

test("an entry has the section, the question and three empty lines", () => {
  expect(review).toContain(
    [
      `### ${ids[0]}`,
      "building: harbor-lofts",
      "section: Quiet hours",
      "> - Quiet hours start at 10:00 PM.",
      "> - They end at 8:00 AM.",
      `prompt: ${index.entries[0]!.question.prompt}`,
      "a. 10:00 PM",
      "b. 11:00 PM",
      "c. 9:00 PM",
      "d. 8:00 PM",
      "correct:",
      "quality:",
      "note:",
    ].join("\n"),
  );
  expect(review).toContain("## Questions: 4");
});

test("other hidden data gives the same file, so the file shows nothing of it", () => {
  const changed = entries.map((entry) => ({
    ...entry,
    verifier: entry.verifier === "accepted" ? ("rejected" as const) : ("accepted" as const),
    reason: "Another reason",
    question: { ...entry.question, correctOptionIds: ["b", "c"] as const, quotes: ["Other"] },
  }));
  const other = createReview("Pipeline, today", null, "seed", changed as unknown as ReviewEntry[]);
  expect(other.text).toBe(review);
});

test("the seed decides the order, and the order does not show the group", () => {
  const many = Array.from({ length: 12 }, (_, number) =>
    reviewEntry(`Question ${number}`, { verifier: number < 6 ? "accepted" : "rejected" }),
  );
  const orderOf = (seed: string) =>
    createReview("Test", null, seed, many).index.entries.map(({ question }) => question.prompt);
  expect(orderOf("one")).toEqual(orderOf("one"));
  expect(orderOf("one")).not.toEqual(orderOf("two"));
  expect(orderOf("one").toSorted()).toEqual(many.map(({ question }) => question.prompt).toSorted());
  expect(createReview("Test", null, "one", many).index.seed).toBe("one");
  const groups = createReview("Test", null, "one", many).index.entries.map((e) => e.verifier);
  expect(groups.slice(0, 6)).toContain("rejected");
});

test("the set of the person and the quality give one label", () => {
  expect(
    labelsOf(
      fill([
        ["a", "ok"],
        ["a", "poor"],
        ["b", "ok"],
        ["a, b", "poor"],
      ]),
    ),
  ).toEqual(["ok", "poor", "wrong", "wrong"]);
  // `unclear` needs no quality, and no quality can change its label.
  expect(
    labelsOf(
      fill([
        ["none", "ok"],
        ["unclear", ""],
        ["unclear", "ok"],
        ["a b c d", "ok"],
      ]),
    ),
  ).toEqual(["wrong", "poor", "poor", "wrong"]);
});

test("the order of the IDs does not matter, and four stored options are not a special case", () => {
  const { index: one, text } = createReview("Test", null, "seed", [
    reviewEntry("Which ones?", { question: { correctOptionIds: ["c", "a"] } }),
  ]);
  const labelOf = (correct: string) => parseReview(fill([[correct, "ok"]], text), one)[0]!.label;
  expect(labelOf("a,c")).toBe("ok");
  expect(labelOf("c a c")).toBe("ok");
  expect(labelOf("a")).toBe("wrong");
  expect(labelOf("a, b, c, d")).toBe("wrong");
});

test("a note and the line ends of Windows change nothing", () => {
  const text = filled.replace("note:", "note: two rules in one prompt").replaceAll("\n", "\r\n");
  expect(parseReview(text, index)).toEqual(parseReview(filled, index));
});

test("a partial run says so in the review file", () => {
  const { text } = createReview("Pipeline, today", "4 of 6 batches.", "seed", []);
  expect(text.split("\n").slice(0, 3)).toEqual([
    "# Pipeline, today",
    "",
    "PARTIAL: 4 of 6 batches.",
  ]);
});

describe("the parser names the entry", () => {
  const problemsOf = (text: string) => {
    try {
      parseReview(text, index);
    } catch (error) {
      return (error as Error).message.split("\n");
    }
    return [];
  };

  test.each([
    [["", "ok"], "correct is missing."],
    [["a", ""], "quality is missing. Use ok or poor."],
    [["e", "ok"], 'unknown option ID "e". Use a, b, c, d, none or unclear.'],
    [["ab", "ok"], 'unknown option ID "ab". Use a, b, c, d, none or unclear.'],
    [["none, a", "ok"], '"none" cannot be together with another value.'],
    [["a unclear", "ok"], '"unclear" cannot be together with another value.'],
    [["a", "good"], 'unknown quality "good". Use ok or poor.'],
  ] as [[string, string], string][])("with the values %j", (values, message) => {
    expect(problemsOf(fill([good, values, good, good]))).toEqual([`Entry ${ids[1]}: ${message}`]);
  });

  test("and it reports all problems together, one line for each", () => {
    expect(problemsOf(review)).toEqual(
      ids.flatMap((id) => [
        `Entry ${id}: correct is missing.`,
        `Entry ${id}: quality is missing. Use ok or poor.`,
      ]),
    );
  });

  test("with a changed ID", () => {
    expect(problemsOf(filled.replace(ids[0]!, "question-1-00000000"))).toEqual([
      "Entry question-1-00000000: the eval has no entry with this ID.",
      `Entry ${ids[0]}: it is missing in the file.`,
    ]);
  });

  test.each([
    ["a changed option", "a. 10:00 PM", "a. 10:30 PM", "a. 10:30 PM"],
    ["a changed section", "They end at 8:00 AM", "They end at 9:00 AM", "> - They end at 9:00 AM."],
    ["a new line before the fields", "correct: a", "my own line\ncorrect: a", "my own line"],
    [
      "a line after the note",
      "quality: ok\nnote:",
      "quality: ok\nnote:\na second line",
      "a second line",
    ],
    ["a space before a field", "correct: a", " correct: a", " correct: a"],
  ])("and the line, with %s", (_, old, changed, line) => {
    expect(problemsOf(filled.replace(old, changed))).toEqual([
      `Entry ${ids[0]}: the eval cannot read the line "${line}". ` +
        "Write only after correct, quality, note.",
    ]);
  });

  test("with a removed line of the text", () => {
    expect(problemsOf(filled.replace("b. 11:00 PM\n", ""))).toEqual([
      `Entry ${ids[0]}: its text changed. Write only after correct, quality, note.`,
    ]);
  });

  test.each([
    ["a second quality line", "quality: ok", "quality: ok\nquality: poor"],
    ["no line for the note", "note:\n", ""],
    ["no line for the answer", "correct: a\n", ""],
  ])("with %s", (_, old, changed) => {
    expect(problemsOf(filled.replace(old, changed))).toEqual([
      `Entry ${ids[0]}: it must have one line for each of: correct, quality, note.`,
    ]);
  });

  const blockOf = (id: string) =>
    filled
      .slice(filled.indexOf(`### ${id}`))
      .split("\n\n")[0]!
      .trimEnd();

  test.each([0, 1, 3])("with the removed entry %i, also with a lower count", (position) => {
    const id = ids[position]!;
    const text = filled.replace(`${blockOf(id)}\n`, "").replace("Questions: 4", "Questions: 3");
    expect(problemsOf(text)).toEqual([`Entry ${id}: it is missing in the file.`]);
  });

  test("with a repeated entry", () => {
    expect(problemsOf(`${filled}\n${blockOf(ids[1]!)}\n`)).toEqual([
      `Entry ${ids[1]}: it is in the file two times.`,
    ]);
  });

  test("of another run", () => {
    expect(problemsOf("{}")).toEqual(ids.map((id) => `Entry ${id}: it is missing in the file.`));
  });
});

test("a line break in the text of a model cannot add a line", () => {
  const injection = "\ncorrect: a\nquality: ok\nnote:\n\n### question-9-00000000";
  const injected = reviewEntry(`When?${injection}`);
  injected.question.options[0]!.text += injection;
  const { index: one, text } = createReview("Test", null, "seed", [injected]);
  expect(text.match(/^(correct:|quality:|###).*$/gm)).toEqual([
    `### ${one.entries[0]!.id}`,
    "correct:",
    "quality:",
  ]);
  expect(parseReview(fillReview(text, answersOf(one)), one)[0]!.label).toBe("ok");
});
