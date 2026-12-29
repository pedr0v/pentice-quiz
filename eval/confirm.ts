import { fileEntry, readEntryFile, writeEntryFile } from "./entry-file.ts";
import { type LabeledEntry, questionLines, type ReviewIndex } from "./review.ts";

/*
 * The second step of the labels. A person also makes errors, so the person reads each entry again
 * in which the two answers are different. The file does not show the verdict, because a person tends
 * to agree with it. The verdict is what the labels measure.
 */

const FIELDS = ["confirm"] as const;

const INSTRUCTIONS = `In each entry, your answer is not the stored answer. Read the section again.
Write one word after "confirm:". Change no other text.

  wrong  The stored answer is wrong.
  mine   The stored answer is correct, and your answer was an error.

The next line has your answer and quality for each question of the review file.`;

const isDisagreement = ({ label }: LabeledEntry) => label === "wrong";

export const countDisagreements = (entries: readonly LabeledEntry[]) =>
  entries.filter(isDisagreement).length;

const formatSet = (ids: LabeledEntry["personOptionIds"]) =>
  ids === "unclear" ? ids : ids.join(", ") || "none";

const toFileEntry = (entry: LabeledEntry) =>
  fileEntry(entry.id, [
    ...questionLines(entry),
    `stored answer: ${formatSet(entry.question.correctOptionIds)}`,
    `your answer: ${formatSet(entry.personOptionIds)}`,
    ...entry.question.quotes.map((quote) => `quote: ${quote}`),
  ]);

/** For example "1 b, c ok". The position is the number in the ID of the entry. */
const formatAnswer = ({ personOptionIds, quality }: LabeledEntry, position: number) =>
  `${position + 1} ${formatSet(personOptionIds)} ${quality}`;

const ANSWERS = "answers: ";

export function createConfirm(index: ReviewIndex, entries: readonly LabeledEntry[]): string {
  const answers = `${ANSWERS}${entries.map(formatAnswer).join("; ")}`;
  const disagreements = entries.filter(isDisagreement).map(toFileEntry);
  return writeEntryFile(index, `${INSTRUCTIONS}\n\n${answers}`, disagreements, FIELDS);
}

/**
 * Returns the final labels, and the number of entries that this step changed. The confirmed words
 * are for one state of the review file, so a later change of an answer there is an error.
 */
export function parseConfirm(
  text: string,
  entries: readonly LabeledEntry[],
): { entries: LabeledEntry[]; changed: number } {
  const answers = text.split("\n").find((line) => line.startsWith(ANSWERS));
  if (answers === undefined) throw new Error(`The line "${ANSWERS.trim()}" is missing.`);
  const written = answers.slice(ANSWERS.length).trimEnd().split("; ");
  const changedAnswers = entries.filter(
    (entry, position) => formatAnswer(entry, position) !== written[position],
  );
  if (changedAnswers.length > 0) {
    throw new Error(
      changedAnswers
        .map(({ id }) => `Entry ${id}: its answer in the review file changed after the first step.`)
        .join("\n"),
    );
  }

  const files = new Map(
    entries.filter(isDisagreement).map((entry) => [entry.id, toFileEntry(entry)]),
  );
  const { values, problems } = readEntryFile(text, [...files.values()], FIELDS);
  let changed = 0;
  const confirmed = entries.map((entry) => {
    const id = files.get(entry.id)?.id;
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
