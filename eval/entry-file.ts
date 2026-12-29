import { createHash } from "node:crypto";

/*
 * A person fills two text files after a pipeline run. Both have this format: one fact per line, and
 * empty fields at the end of each entry. A person needs no quotes, commas or escapes, as JSON or
 * CSV would need. The parser reads each line, so it can name each error.
 * The ID of an entry has a hash of its text, and the eval knows the list of all IDs. The parser thus
 * finds an accidental change, a removed entry and an added entry. It is no protection against a
 * person who changes all files.
 */

export type FileEntry = { id: string; lines: string[] };

/** LLM text can hold a line break. Without this change, it could add a false field. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const hashOf = (lines: readonly string[]) =>
  createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 8);

export function fileEntry(name: string, lines: readonly string[]): FileEntry {
  const text = lines.map(oneLine);
  return { id: `${name}-${hashOf(text)}`, lines: text };
}

export function writeEntryFile(
  { title, partial }: { title: string; partial: string | null },
  instructions: string,
  entries: readonly FileEntry[],
  fields: readonly string[],
): string {
  const blocks = entries.map(({ id, lines }) =>
    [`### ${id}`, ...lines, ...fields.map((field) => `${field}:`)].join("\n"),
  );
  const parts = [
    `# ${oneLine(title)}`,
    ...(partial === null ? [] : [`PARTIAL: ${partial}`]),
    instructions,
    `## Questions: ${entries.length}`,
    ...blocks,
  ];
  return `${parts.join("\n\n")}\n`;
}

/**
 * Reads the fields of each entry. `problems` has one line for each problem, with the ID of the
 * entry. An entry with a problem has no values.
 */
export function readEntryFile(
  text: string,
  ids: readonly string[],
  fields: readonly string[],
): { values: Map<string, string[]>; problems: string[] } {
  const found = new Map<string, string[]>();
  const values = new Map<string, string[]>();
  const problems: string[] = [];
  for (const block of text.split(/^(?=### )/m).slice(1)) {
    const [heading = "", ...lines] = filledLines(block);
    const id = heading.slice("### ".length);
    if (!ids.includes(id)) problems.push(`Entry ${id}: the eval has no entry with this ID.`);
    if (found.has(id)) problems.push(`Entry ${id}: it is in the file two times.`);
    found.set(id, lines);
  }
  for (const id of ids) {
    const lines = found.get(id);
    if (!lines) {
      problems.push(`Entry ${id}: it is missing in the file.`);
      continue;
    }
    // Each line of the text starts with its own mark, so the first field starts the fields.
    const start = lines.findIndex((line) => line.startsWith(`${fields[0]}:`));
    const written = start === -1 ? [] : lines.slice(start);
    const hasFields =
      written.length === fields.length &&
      fields.every((field, index) => written[index]!.startsWith(`${field}:`));
    if (!hasFields) {
      problems.push(`Entry ${id}: it must end with one line for each of: ${fields.join(", ")}.`);
    } else if (!id.endsWith(`-${hashOf(lines.slice(0, start))}`)) {
      problems.push(`Entry ${id}: its text changed. Write only after ${fields.join(", ")}.`);
    } else {
      values.set(
        id,
        fields.map((field, index) => written[index]!.slice(field.length + 1).trim()),
      );
    }
  }
  return { values, problems };
}

/** Editors can add or remove empty lines and spaces at the end of a line. */
const filledLines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "");
