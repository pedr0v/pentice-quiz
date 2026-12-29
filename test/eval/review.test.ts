import { expect, test } from "vitest";
import { formatReview, type ReviewEntry } from "../../eval/review.ts";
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
