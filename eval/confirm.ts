import { fileEntry, readEntryFile, writeEntryFile } from "./entry-file.ts";
import { type LabeledEntry, questionLines, type ReviewIndex } from "./review.ts";

/*
 * The second step of the labels. A person also makes errors, so the person reads each entry again
 * in which the two answers are different. Now the file shows both answers and the verdict.
 */

const FIELDS = ["confirm"] as const;

const INSTRUCTIONS = `In each entry, your answer is not the stored answer. Read the section again.
Write one word after "confirm:". Change no other text.

  wrong  The stored answer is wrong.
  mine   The stored answer is correct, and your answer was an error.`;

const isDisagreement = ({ label }: LabeledEntry) => label === "wrong";

export const countDisagreements = (entries: readonly LabeledEntry[]) =>
  entries.filter(isDisagreement).length;

const toFileEntry = (entry: LabeledEntry) => {
  const { question, verifier, reason, personOptionIds } = entry;
  const set = (ids: LabeledEntry["personOptionIds"]) =>
    ids === "unclear" ? ids : ids.join(", ") || "none";
  // The hash also has both answers, so a later change of the first file does not stay hidden.
  return fileEntry(entry.id, [
    ...questionLines(entry),
    `stored answer: ${set(question.correctOptionIds)}`,
    `your answer: ${set(personOptionIds)}`,
    ...question.quotes.map((quote) => `quote: ${quote}`),
    `verifier: ${verifier}${reason === null ? "" : `. ${reason}`}`,
  ]);
};

export function createConfirm(index: ReviewIndex, entries: readonly LabeledEntry[]): string {
  const disagreements = entries.filter(isDisagreement).map(toFileEntry);
  return writeEntryFile(index, INSTRUCTIONS, disagreements, FIELDS);
}

/** True if the person wrote something, so the eval must not replace the file. */
export const hasConfirmations = (text: string) => /^confirm:[ \t]*\S/m.test(text);

/** Returns the final labels, and the number of entries that this step changed. */
export function parseConfirm(
  text: string,
  entries: readonly LabeledEntry[],
): { entries: LabeledEntry[]; changed: number } {
  const ids = new Map(
    entries.filter(isDisagreement).map((entry) => [entry.id, toFileEntry(entry).id]),
  );
  const { values, problems } = readEntryFile(text, [...ids.values()], FIELDS);
  let changed = 0;
  const confirmed = entries.map((entry) => {
    const id = ids.get(entry.id);
    const [word] = (id !== undefined && values.get(id)) || [];
    if (word === undefined || word === "wrong") return entry;
    if (word !== "mine") {
      const problem = word === "" ? "confirm is missing." : `unknown value "${word}".`;
      problems.push(`Entry ${id}: ${problem} Use wrong or mine.`);
    }
    changed++;
    // The stored answer is correct, so the quality decides.
    return { ...entry, label: entry.quality };
  });
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { entries: confirmed, changed };
}
