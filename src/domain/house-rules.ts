import { normalizeText } from "./text.ts";

export type Section = {
  /** Unique in the document. */
  name: string;
  /** Position in the document, from 0. */
  order: number;
  /** The Markdown under the heading. */
  text: string;
};

export type HouseRules = { title: string; sections: Section[] };

/**
 * `intro` is the Markdown between the title and the first section, or an empty string. Only the
 * guest pages show it. It is not in `HouseRules`, so no question comes from it.
 */
export type HouseRulesDocument = HouseRules & { intro: string };

const HEADING_MARK = /^ {0,3}(#{1,6})[ \t]/;
const CODE_FENCE = /^ {0,3}(```|~~~)/;

/**
 * The first heading of level 1 is the title. The next heading gives the level of the sections.
 * A deeper heading stays in the text of its section, because it can hold an exception to the
 * rules above it. A document without another heading is one section with the name of the title.
 * Returns null if the document has no heading or no text.
 */
export function parseHouseRules(markdown: string): HouseRulesDocument | null {
  const lines = markdown.split(/\r?\n/);
  const headings = findHeadings(lines);
  const firstOfLevel1 = headings.findIndex((heading) => heading?.level === 1);
  // Without a heading of level 1, the first heading is the title and also a section.
  const titleLine =
    firstOfLevel1 === -1 ? headings.findIndex((heading) => heading !== null) : firstOfLevel1;
  if (titleLine === -1) return null;
  const title = headings[titleLine]!.name;
  const sectionLevel = headings.slice(titleLine + 1).find((heading) => heading !== null)?.level;

  const outside: string[] = [];
  let linesBeforeTitle = 0;
  const found: { name: string; lines: string[] }[] = [];
  for (const [index, line] of lines.entries()) {
    const heading = headings[index]!;
    if (index === titleLine) linesBeforeTitle = outside.length;
    if (heading && index === firstOfLevel1) continue;
    if (heading && (index <= titleLine || heading.level <= sectionLevel!)) {
      found.push({ name: heading.name, lines: [] });
    } else (found.at(-1)?.lines ?? outside).push(line);
  }
  // Without a section, this text is the only section and not an introduction.
  const intro = found.length === 0 ? "" : outside.slice(linesBeforeTitle).join("\n").trim();
  if (found.length === 0) found.push({ name: title, lines: outside });

  const sections: Section[] = [];
  const uniqueName = createNamer();
  for (const { name, lines: body } of found) {
    const text = body.join("\n").trim();
    // A heading with nothing below it has no rules.
    if (text === "") continue;
    sections.push({ name: uniqueName(name), order: sections.length, text });
  }
  return sections.length === 0 ? null : { title, intro, sections };
}

type Heading = { level: number; name: string };

/** The heading of each line, or null. A line in a code block is not a heading. */
function findHeadings(lines: readonly string[]): (Heading | null)[] {
  let insideFence = false;
  return lines.map((line) => {
    if (CODE_FENCE.test(line)) insideFence = !insideFence;
    return insideFence ? null : parseHeading(line);
  });
}

/** "## Cars ##" gives level 2 and "Cars". It scans the line a fixed number of times. */
export function parseHeading(line: string): Heading | null {
  const mark = HEADING_MARK.exec(line);
  if (!mark) return null;
  const text = line.slice(mark[0].length).trim();
  let end = text.length;
  while (text[end - 1] === "#") end--;
  // The closing marks are optional and need a space before them, so "C#" keeps its mark.
  const isClosed = end === 0 || /\s/.test(text[end - 1]!);
  const name = (isClosed ? text.slice(0, end) : text).replace(/[*_`]/g, "").trim();
  return name === "" ? null : { level: mark[1]!.length, name };
}

/** Two sections can have the same heading. A question must point to exactly one of them. */
function createNamer(): (name: string) => string {
  const used = new Set<string>();
  // The next number of each heading. Without it, many equal headings need quadratic time.
  const nextCopy = new Map<string, number>();
  return (name) => {
    let candidate = name;
    let copy = nextCopy.get(normalizeText(name)) ?? 2;
    while (used.has(normalizeText(candidate))) candidate = `${name} (${copy++})`;
    nextCopy.set(normalizeText(name), copy);
    used.add(normalizeText(candidate));
    return candidate;
  };
}

export function findSection(sections: readonly Section[], name: string): Section | undefined {
  const key = normalizeText(name.replace(/^#+\s*/, ""));
  return sections.find((section) => normalizeText(section.name) === key);
}
