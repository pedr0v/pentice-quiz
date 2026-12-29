import { createHash } from "node:crypto";
import type { Question } from "../src/domain/question.ts";
import { type Evaluation, formatShare, share } from "./experiment.ts";

/*
 * The review file is plain text with one fact per line. A person needs no quotes, commas or
 * escapes, as JSON or CSV would need. The parser reads each line, so it can name each error.
 * The ID of an entry has a hash of its text, so a changed question cannot keep its label.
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

const entryId = (group: Group, position: number, lines: readonly string[]) => {
  const hash = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 8);
  return `${group}-${position}-${hash}`;
};

const groupHeading = (group: Group, count: number) => `## ${GROUP_TITLES[group]}: ${count}`;

export function formatReview(title: string, entries: ReviewEntries): string {
  const blocks = GROUPS.flatMap((group) => [
    groupHeading(group, entries[group].length),
    ...entries[group].map((entry, index) => {
      const lines = entryLines(entry);
      return [`### ${entryId(group, index + 1, lines)}`, ...lines, "label:"].join("\n");
    }),
  ]);
  return `${[`# ${oneLine(title)}`, INSTRUCTIONS, ...blocks].join("\n\n")}\n`;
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

/** Reads a labeled file. The error has one line for each problem, with the ID of the entry. */
export function parseReview(text: string): { title: string; labels: Labeled } {
  const [intro = [], ...blocks] = text.split(/^(?=##)/m).map(filledLines);
  const labels: Labeled = { accepted: [], rejected: [] };
  const counts = new Map<Group, number>();
  const positions: Record<Group, number> = { accepted: 0, rejected: 0 };
  const problems: string[] = [];
  let group: Group | undefined;

  for (const [heading = "", ...lines] of blocks) {
    if (group !== undefined && heading.startsWith("### ")) {
      const id = heading.slice("### ".length);
      const result = parseEntry(group, ++positions[group], id, lines);
      if (result.ok) labels[group].push(result.label);
      else problems.push(`Entry ${id}: ${result.problem}`);
      continue;
    }
    const [, title, count] = /^## (.*): (\d+)$/.exec(heading) ?? [];
    group = GROUPS.find((name) => GROUP_TITLES[name] === title);
    if (group === undefined) throw new Error(`This heading is not correct: "${heading}"`);
    counts.set(group, Number(count));
  }
  for (const name of GROUPS) {
    const count = counts.get(name);
    if (count === undefined) problems.push(`The group "${GROUP_TITLES[name]}" is missing.`);
    else if (count !== positions[name]) {
      const found = `${positions[name]} entries, but its heading says ${count}`;
      problems.push(`The group "${GROUP_TITLES[name]}" has ${found}.`);
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { title: (intro[0] ?? "").replace(/^# /, ""), labels };
}

/** Editors can add or remove empty lines and spaces at the end of a line. */
const filledLines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");

type EntryResult = { ok: true; label: Label } | { ok: false; problem: string };

function parseEntry(
  group: Group,
  position: number,
  id: string,
  lines: readonly string[],
): EntryResult {
  const labelLine = lines.at(-1) ?? "";
  if (!labelLine.startsWith("label:")) {
    return { ok: false, problem: "the last line must be the label line." };
  }
  const expectedId = entryId(group, position, lines.slice(0, -1));
  if (id !== expectedId) {
    const problem = `the ID, the text or the position changed. The expected ID is ${expectedId}.`;
    return { ok: false, problem };
  }
  const [word = ""] = labelLine.slice("label:".length).trim().split(/\s+/);
  if (word === "") return { ok: false, problem: "the label is missing." };
  const label = LABELS.find((name) => name === word);
  if (!label) {
    return { ok: false, problem: `unknown label "${word}". Use ${LABELS.join(", ")}.` };
  }
  return { ok: true, label };
}

export function labelRates({ accepted, rejected }: Labeled): Evaluation[] {
  const count = (labels: Label[], label: Label) => labels.filter((item) => item === label).length;
  return [
    ...share("wrong_in_bank", count(accepted, "wrong"), accepted.length),
    ...share("poor_in_bank", count(accepted, "poor"), accepted.length),
    ...share("good_rejected_by_verifier", count(rejected, "ok"), rejected.length),
  ];
}

/** A Markdown block, ready for the README. */
export function formatLabels({ title, labels }: ReturnType<typeof parseReview>): string {
  const rates = labelRates(labels);
  const row = (text: string, name: string) => {
    const rate = rates.find((item) => item.name === name);
    return `| ${text} (\`${name}\`) | ${rate ? formatShare(rate) : "no data"} |`;
  };
  return [
    title,
    "",
    "| Measure of the labeled questions | Result |",
    "|---|---|",
    row("Wrong questions in the bank", "wrong_in_bank"),
    row("Poor questions in the bank", "poor_in_bank"),
    row("Good questions that the verifier rejected", "good_rejected_by_verifier"),
  ].join("\n");
}
