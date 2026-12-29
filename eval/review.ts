import { createHash } from "node:crypto";
import type { Question } from "../src/domain/question.ts";

/*
 * The review file is plain text with one fact per line. A person needs no quotes, commas or
 * escapes, as JSON or CSV would need.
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
