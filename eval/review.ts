import { createHash } from "node:crypto";
import type { Question } from "../src/domain/question.ts";
import { type Evaluation, formatShare, share } from "./experiment.ts";

/*
 * The review file is plain text with one fact per line. A person needs no quotes, commas or
 * escapes, as JSON or CSV would need. The parser reads each line, so it can name each error.
 * The ID of an entry has a hash of its text, and the result file has the list of all IDs. The
 * parser thus finds an accidental change, a removed entry and an added entry. It is no protection
 * against a person who changes both files.
 */

export type ReviewEntry = {
  building: string;
  question: Question;
  /** The reason of the verifier, only for a rejected question. */
  reason?: string;
};

type Group = "accepted" | "rejected";
export type ReviewEntries = Record<Group, ReviewEntry[]>;

const LABELS = ["ok", "wrong", "poor"] as const;
type Label = (typeof LABELS)[number];
type Labeled = Record<Group, Label[]>;

/** The part of the result file that the command `--labels` needs. */
export type ReviewIndex = {
  title: string;
  /** The reason why the run is partial, or null. */
  partial: string | null;
  entryIds: Record<Group, string[]>;
};

const GROUP_TITLES: Record<Group, string> = {
  accepted: "Accepted by all five gates",
  rejected: "Rejected only by the verifier",
};
const GROUPS = ["accepted", "rejected"] as const;

const INSTRUCTIONS = `Read each question together with its section in house-rules/house-rules-<building>.md.
[x] marks a stored correct option. Write one label after each "label:". Change no other line.

  ok     The stored answer is correct and complete, and the question is clear.
  wrong  The stored answer is wrong, the rules do not support it, or a distractor is also true.
  poor   The stored answer is correct, but the question is unclear or trivial.

A note can follow the label on the same line, for example "label: poor two rules in one prompt".`;

/** LLM text can hold a line break. Without this change, it could add a false label line. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const hashOf = (lines: readonly string[]) =>
  createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 8);

const partialLine = (partial: string | null) => (partial ? [`PARTIAL: ${partial}`] : []);

export function createReview(
  title: string,
  partial: string | null,
  entries: ReviewEntries,
): { index: ReviewIndex; text: string } {
  const entryIds: ReviewIndex["entryIds"] = { accepted: [], rejected: [] };
  const blocks = GROUPS.flatMap((group) => [
    `## ${GROUP_TITLES[group]}: ${entries[group].length}`,
    ...entries[group].map((entry, index) => {
      const lines = entryLines(entry);
      const id = `${group}-${index + 1}-${hashOf(lines)}`;
      entryIds[group].push(id);
      return [`### ${id}`, ...lines, "label:"].join("\n");
    }),
  ]);
  const parts = [`# ${oneLine(title)}`, ...partialLine(partial), INSTRUCTIONS, ...blocks];
  return { index: { title, partial, entryIds }, text: `${parts.join("\n\n")}\n` };
}

function entryLines({ building, question, reason }: ReviewEntry): string[] {
  const { section, prompt, options, correctOptionIds, quotes } = question;
  return [
    `building: ${building}`,
    `section: ${section}`,
    `prompt: ${prompt}`,
    ...options.map(
      ({ id, text }) => `[${correctOptionIds.includes(id) ? "x" : " "}] ${id}. ${text}`,
    ),
    ...quotes.map((quote) => `quote: ${quote}`),
    ...(reason === undefined ? [] : [`verifier: ${reason}`]),
  ].map(oneLine);
}

/**
 * Reads the labels of the entries in the result file. The error has one line for each problem,
 * with the ID of the entry.
 */
export function parseReview(text: string, { entryIds }: ReviewIndex): Labeled {
  const entries = new Map<string, string[]>();
  const problems: string[] = [];
  const known = new Set(Object.values(entryIds).flat());
  for (const block of text.split(/^(?=### )/m).slice(1)) {
    // The heading of the next group is after the last entry of a group.
    const [heading = "", ...lines] = filledLines(block.split(/^## /m)[0]!);
    const id = heading.slice("### ".length);
    if (!known.has(id)) problems.push(`Entry ${id}: the result file has no entry with this ID.`);
    if (entries.has(id)) problems.push(`Entry ${id}: it is in the file two times.`);
    entries.set(id, lines);
  }
  const labels: Labeled = { accepted: [], rejected: [] };
  for (const group of GROUPS) {
    for (const id of entryIds[group]) {
      const result = parseEntry(id, entries.get(id));
      if (result.ok) labels[group].push(result.label);
      else problems.push(`Entry ${id}: ${result.problem}`);
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return labels;
}

/** Editors can add or remove empty lines and spaces at the end of a line. */
const filledLines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");

type EntryResult = { ok: true; label: Label } | { ok: false; problem: string };

function parseEntry(id: string, lines: readonly string[] | undefined): EntryResult {
  if (!lines) return { ok: false, problem: "it is missing in the review file." };
  const labelLine = lines.at(-1) ?? "";
  if (!labelLine.startsWith("label:")) {
    return { ok: false, problem: "the last line must be the label line." };
  }
  if (!id.endsWith(`-${hashOf(lines.slice(0, -1))}`)) {
    return { ok: false, problem: "its text changed. Only the label line can change." };
  }
  const [word = ""] = labelLine.slice("label:".length).trim().split(/\s+/);
  if (word === "") return { ok: false, problem: "the label is missing." };
  const label = LABELS.find((name) => name === word);
  if (!label) {
    return { ok: false, problem: `unknown label "${word}". Use ${LABELS.join(", ")}.` };
  }
  return { ok: true, label };
}

/** A good question has the label `ok`. */
export function labelRates({ accepted, rejected }: Labeled): Evaluation[] {
  const count = (labels: Label[], label: Label) => labels.filter((item) => item === label).length;
  const goodRejected = count(rejected, "ok");
  const good = count(accepted, "ok") + goodRejected;
  return [
    ...share("wrong_in_bank", count(accepted, "wrong"), accepted.length),
    ...share("poor_in_bank", count(accepted, "poor"), accepted.length),
    ...share("rejections_that_were_good", goodRejected, rejected.length),
    ...share("good_questions_rejected", goodRejected, good),
  ];
}

/** A Markdown block, ready for the README. */
export function formatLabels({ title, partial }: ReviewIndex, labels: Labeled): string {
  const rates = labelRates(labels);
  const row = (text: string, name: string) => {
    const rate = rates.find((item) => item.name === name);
    return `| ${text} (\`${name}\`) | ${rate ? formatShare(rate) : "no data"} |`;
  };
  return [
    title,
    "",
    ...partialLine(partial).flatMap((line) => [line, ""]),
    "| Measure of the labeled questions | Result |",
    "|---|---|",
    row("Accepted questions that are wrong", "wrong_in_bank"),
    row("Accepted questions that are poor", "poor_in_bank"),
    row("Verifier rejections that were good questions", "rejections_that_were_good"),
    row("Good questions that the verifier rejected", "good_questions_rejected"),
  ].join("\n");
}
