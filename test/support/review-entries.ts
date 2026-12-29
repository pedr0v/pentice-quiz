import type { LabeledEntry, ReviewEntry, ReviewIndex } from "../../eval/review.ts";

/** A candidate about the quiet hours, with "a" as the stored answer. */
export function reviewEntry(
  prompt: string,
  {
    question,
    ...changes
  }: Partial<Omit<ReviewEntry, "question">> & {
    question?: Partial<ReviewEntry["question"]>;
  } = {},
): ReviewEntry {
  return {
    building: "harbor-lofts",
    section: {
      name: "Quiet hours",
      order: 0,
      text: "- Quiet hours start at 10:00 PM.\n\n- They end at 8:00 AM.",
    },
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
      risk: 0,
      promptKey: prompt,
      factKey: prompt,
      ...question,
    },
    verifier: "accepted",
    reason: null,
    isInBankWithoutVerifier: true,
    ...changes,
  };
}

/** Writes the values of each entry, in the order of the file, for example ["b", "ok"]. */
export function fillReview(text: string, answers: readonly (readonly [string, string])[]): string {
  const rest = [...answers];
  return text.replace(/^correct:\nquality:\n/gm, () => {
    const [correct, quality] = rest.shift()!;
    return `correct: ${correct}\nquality: ${quality}\n`;
  });
}

/** Answers each entry with the stored set and the quality `ok`. `change` replaces an answer. */
export const answersOf = (
  { entries }: ReviewIndex,
  change: (entry: ReviewIndex["entries"][number]) => readonly [string, string] | undefined = () =>
    undefined,
) =>
  entries.map(
    (entry) => change(entry) ?? ([entry.question.correctOptionIds.join(", "), "ok"] as const),
  );

/** An entry with its final label, for the measures. */
export function labeledEntry(
  changes: Pick<LabeledEntry, "label" | "verifier"> & Partial<ReviewEntry>,
): LabeledEntry {
  const { label } = changes;
  return {
    ...reviewEntry("When do they start?"),
    id: "question-1-00000000",
    personOptionIds: label === "wrong" ? ["b"] : ["a"],
    quality: label === "wrong" ? "ok" : label,
    ...changes,
  };
}
