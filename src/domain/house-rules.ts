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

const HEADING_MARK = /^ {0,3}(#{1,6})[ \t]/;
const CODE_FENCE = /^ {0,3}(```|~~~)/;

/**
 * Each heading of level 2 or deeper starts a section.
 * A document without such a heading is one section with the name of the title.
 * Returns null if the document has no heading or no text.
 */
export function parseHouseRules(markdown: string): HouseRules | null {
  let title: string | undefined;
  let firstHeading: string | undefined;
  let insideFence = false;
  const intro: string[] = [];
  const found: { name: string; lines: string[] }[] = [];

  for (const line of markdown.split(/\r?\n/)) {
    if (CODE_FENCE.test(line)) insideFence = !insideFence;
    const heading = insideFence ? null : parseHeading(line);
    if (!heading) {
      (found.at(-1)?.lines ?? intro).push(line);
      continue;
    }
    const { level, name } = heading;
    firstHeading ??= name;
    if (level === 1) title ??= name;
    else found.push({ name, lines: [] });
  }

  title ??= firstHeading;
  if (title === undefined) return null;
  if (found.length === 0) found.push({ name: title, lines: intro });

  const sections: Section[] = [];
  for (const { name, lines } of found) {
    const text = lines.join("\n").trim();
    // A parent heading that only groups other headings has no rules of its own.
    if (text === "") continue;
    sections.push({ name: uniqueName(name, sections), order: sections.length, text });
  }
  return sections.length === 0 ? null : { title, sections };
}

/** "## Cars ##" gives level 2 and "Cars". It scans the line a fixed number of times. */
function parseHeading(line: string): { level: number; name: string } | null {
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
function uniqueName(name: string, sections: readonly Section[]): string {
  let candidate = name;
  for (let copy = 2; findSection(sections, candidate); copy++) candidate = `${name} (${copy})`;
  return candidate;
}

export function findSection(sections: readonly Section[], name: string): Section | undefined {
  const key = normalizeText(name.replace(/^#+\s*/, ""));
  return sections.find((section) => normalizeText(section.name) === key);
}
