import type { Section } from "../src/domain/house-rules.ts";
import { OPTION_IDS, type OptionId, type Question } from "../src/domain/question.ts";
import { seededRandom, shuffle } from "../src/domain/random.ts";
import type { Verdict } from "../src/generation/verify.ts";
import { fileEntry, readEntryFile, writeEntryFile } from "./entry-file.ts";
import type { AnnexBuilding } from "./sets.ts";

/*
 * The review file is blind. A person who sees the stored answer or the opinion of the verifier
 * tends to agree with it. The result file holds what the review file hides.
 */

/** `no answer` means that the verifier gave no verdict. In production, it is a rejection. */
export const OUTCOMES = ["accepted", "rejected", "no answer"] as const;
export type Outcome = (typeof OUTCOMES)[number];

const OUTCOME_OF = {
  agrees: "accepted",
  disagrees: "rejected",
  unclear: "rejected",
  unavailable: "no answer",
} as const satisfies Record<Verdict["status"], Outcome>;

export const outcomeOf = (status: Verdict["status"]): Outcome => OUTCOME_OF[status];

/** A candidate that is in the bank with the verifier, in the bank without it, or in both. */
export type ReviewEntry = {
  building: AnnexBuilding;
  section: Section;
  question: Question;
  /** Null if the verifier never received the question, because gate 4 of production rejected it. */
  verifier: Outcome | null;
  /** The text of the gate or the error of the verifier. It is null for an accepted question. */
  reason: string | null;
  /** False if a bank without a verifier has an earlier question with the same prompt or fact. */
  isInBankWithoutVerifier: boolean;
};
type IndexedEntry = ReviewEntry & { id: string };

/** The part of the result file that the command `--labels` needs. */
export type ReviewIndex = {
  title: string;
  /** The reason why the run is partial, or null. */
  partial: string | null;
  /** The seed of the entry order. */
  seed: string;
  entries: IndexedEntry[];
};

export const LABELS = ["ok", "wrong", "poor"] as const;
export type Label = (typeof LABELS)[number];
type Quality = Exclude<Label, "wrong">;

export type LabeledEntry = IndexedEntry & {
  label: Label;
  quality: Quality;
  /** The options that the person found in the section. */
  personOptionIds: OptionId[] | "unclear";
};

const FIELDS = ["correct", "quality", "note"] as const;

const INSTRUCTIONS = `Read the section of each entry, and answer the question from the section alone.
The lines with ">" are the section. Write after "correct:", "quality:" and "note:". Change no other text.

  correct:  The IDs of all options that the section supports, for example "a" or "a, c".
            All four IDs are valid. Write "none" if the section supports no option.
            Write "unclear" if you cannot decide.
  quality:  "ok", or "poor" for a question that is unclear, ambiguous or trivial.
            After "unclear", this line can stay empty.
  note:     Optional.`;

/** The lines that a person needs to answer the question. */
export function questionLines({ building, section, question }: ReviewEntry): string[] {
  return [
    `building: ${building}`,
    `section: ${section.name}`,
    ...section.text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => `> ${line}`),
    `prompt: ${question.prompt}`,
    ...question.options.map(({ id, text }) => `${id}. ${text}`),
  ];
}

/** The position is part of the ID, and the result file keeps the order of the entries. */
const toFileEntry = (entry: ReviewEntry, position: number) =>
  fileEntry(`question-${position + 1}`, questionLines(entry));

export function createReview(
  title: string,
  partial: string | null,
  seed: string,
  entries: readonly ReviewEntry[],
): { index: ReviewIndex; text: string } {
  const shuffled = shuffle(entries, seededRandom(seed)).map((entry, position) => {
    const file = toFileEntry(entry, position);
    return { entry: { ...entry, id: file.id }, file };
  });
  return {
    index: { title, partial, seed, entries: shuffled.map(({ entry }) => entry) },
    text: writeEntryFile(
      { title, partial },
      INSTRUCTIONS,
      shuffled.map(({ file }) => file),
      FIELDS,
    ),
  };
}

/** Derives one label per entry. The error has one line for each problem. */
export function parseReview(text: string, { entries }: ReviewIndex): LabeledEntry[] {
  const { values, problems } = readEntryFile(text, entries.map(toFileEntry), FIELDS);
  const labeled = entries.flatMap((entry) => {
    const written = values.get(entry.id);
    if (!written) return [];
    const [correct = "", quality = ""] = written;
    const personOptionIds = parseCorrect(correct);
    const isUnclear = personOptionIds === "unclear";
    if (personOptionIds instanceof Error) {
      problems.push(`Entry ${entry.id}: ${personOptionIds.message}`);
    }
    if (quality !== "ok" && quality !== "poor" && !(isUnclear && quality === "")) {
      const problem = quality === "" ? "quality is missing." : `unknown quality "${quality}".`;
      problems.push(`Entry ${entry.id}: ${problem} Use ok or poor.`);
    }
    if (personOptionIds instanceof Error) return [];
    const derived: Quality = isUnclear || quality !== "ok" ? "poor" : "ok";
    const label: Label =
      isUnclear || isSameSet(personOptionIds, entry.question.correctOptionIds) ? derived : "wrong";
    return [{ ...entry, label, quality: derived, personOptionIds }];
  });
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return labeled;
}

function parseCorrect(value: string): OptionId[] | "unclear" | Error {
  const words = value.split(/[\s,]+/).filter((word) => word !== "");
  if (words.length === 0) return new Error("correct is missing.");
  for (const alone of ["none", "unclear"] as const) {
    if (!words.includes(alone)) continue;
    if (words.length > 1) return new Error(`"${alone}" cannot be together with another value.`);
    return alone === "none" ? [] : alone;
  }
  const unknown = words.find((word) => !OPTION_IDS.some((id) => id === word));
  if (unknown !== undefined) {
    return new Error(`unknown option ID "${unknown}". Use a, b, c, d, none or unclear.`);
  }
  return OPTION_IDS.filter((id) => words.includes(id));
}

/** Neither set has an ID two times. */
const isSameSet = (first: readonly OptionId[], second: readonly OptionId[]) =>
  first.length === second.length && first.every((id) => second.includes(id));
