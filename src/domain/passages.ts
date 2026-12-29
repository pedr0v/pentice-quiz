import { parseHeading } from "./house-rules.ts";
import { normalizeText, stripMarkdown } from "./text.ts";

const HEADING_MARKS = /^ {0,3}#{1,6}[ \t]/gm;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const ENDS_SENTENCE = /[.!?]["')*_]*$/;
const STARTS_SENTENCE = /^["'(*_]*[\p{Lu}\p{N}]/u;
// These words end with a period inside a sentence. A wrong join only makes a passage longer.
const ABBREVIATION = new RegExp(
  String.raw`^[\W\d]*(?:[ap]\.m|e\.g|i\.e|etc|approx|vs|ext|no|nr|st|ave|mr|mrs|ms|dr|apt|max|min|` +
    "mon|tues?|wed|thu(?:rs?)?|fri|sat|sun|" +
    String.raw`jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.["')*_]*$`,
  "i",
);

/** A part of the text with the complete rule around it. */
type Segment = {
  text: string;
  /** For a bullet, it includes the introduction of the list: "Not allowed:" before "Pets". */
  passage: string;
  /** True for the introduction itself. It is not a rule without a bullet. */
  isIntroduction: boolean;
  /** True for a subheading. It names the rules below it. */
  isHeading: boolean;
};

/** Splits the Markdown text of a section into rules: a sentence, or a bullet of an introduced list. */
export function splitPassages(text: string): string[] {
  return splitSegments(text)
    .filter(({ isIntroduction, isHeading }) => !isIntroduction && !isHeading)
    .map(({ passage }) => passage);
}

function splitSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  // The introductions around the current line, the outer list first.
  const open: { indent: number; segment: Segment }[] = [];
  for (const lines of splitBlocks(text)) {
    // A paragraph closes all lists. A bullet closes the lists of its own level and deeper.
    const indent = LIST_ITEM.test(lines[0]!) ? lines[0]!.search(/\S/) : -1;
    while (open.length > 0 && open.at(-1)!.indent >= indent) open.pop();

    const heading = parseHeading(lines[0]!);
    const block = stripMarkdown(heading?.name ?? lines.join("\n"));
    const introduction = open.at(-1)?.segment;
    if (introduction) introduction.isIntroduction = true;
    // The introduction applies to the complete bullet, so the bullet stays in one part.
    for (const part of introduction ? [block] : splitSentences(block)) {
      const passage = introduction ? `${introduction.passage} ${part}` : part;
      segments.push({ text: part, passage, isIntroduction: false, isHeading: heading !== null });
    }
    if (block.endsWith(":")) open.push({ indent, segment: segments.at(-1)! });
  }
  return segments;
}

/** A block is one paragraph, one list item or one subheading. */
function splitBlocks(text: string): string[][] {
  const blocks: string[][] = [];
  let isOpen = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      isOpen = false;
      continue;
    }
    const isHeading = parseHeading(line) !== null;
    if (!isOpen || isHeading || LIST_ITEM.test(line)) blocks.push([]);
    blocks.at(-1)!.push(line);
    isOpen = !isHeading;
  }
  return blocks;
}

function splitSentences(block: string): string[] {
  const sentences: string[][] = [[]];
  const words = block.split(" ").filter((word) => word !== "");
  words.forEach((word, index) => {
    const previous = words[index - 1];
    const isListNumber = index === 1 && LIST_ITEM.test(`${previous} `);
    const isStart =
      previous !== undefined &&
      !isListNumber &&
      ENDS_SENTENCE.test(previous) &&
      !ABBREVIATION.test(previous) &&
      STARTS_SENTENCE.test(word);
    if (isStart) sentences.push([]);
    sentences.at(-1)!.push(word);
  });
  return sentences.map((sentence) => sentence.join(" ")).filter((sentence) => sentence !== "");
}

/**
 * Finds the complete rules around a quote. A quote can omit a "not" that comes before it, so
 * the app never uses the quote itself. Returns null if the quote is not in the text, or if it
 * starts or ends inside a word, a number or a time.
 */
export function findPassage(sectionText: string, quote: string): string | null {
  const segments = splitSegments(sectionText);
  const wanted = normalizeText(quote.replace(HEADING_MARKS, ""));
  const found = findAround(
    segments.map(({ text }) => text),
    wanted,
  );
  if (found) {
    const around = segments.filter((_, index) => found.has(index));
    // A bullet already includes its introduction.
    const rules = around.filter(({ isIntroduction }) => !isIntroduction);
    return (rules.length > 0 ? rules : around).map(({ passage }) => passage).join(" ");
  }
  // The text has the introduction only one time, but each passage of the list includes it.
  const whole = segments.find(({ passage }) => findAround([passage], wanted) !== null);
  return whole?.passage ?? null;
}

/** Returns the indices of the parts that the quote touches, or null if it is not there. */
function findAround(parts: readonly string[], wanted: string): Set<number> | null {
  const normalized = parts.map(normalizeText);
  const text = normalized.join(" ");
  for (let start = text.indexOf(wanted); start !== -1; start = text.indexOf(wanted, start + 1)) {
    const end = start + wanted.length;
    if (cutsToken(text, start) || cutsToken(text, end)) continue;
    const around = new Set<number>();
    let offset = 0;
    for (const [index, part] of normalized.entries()) {
      if (offset < end && offset + part.length > start) around.add(index);
      offset += part.length + 1; // One space is between two parts.
    }
    return around;
  }
  return null;
}

/** True if the position is inside one word, one number or one time. */
function cutsToken(text: string, position: number): boolean {
  const before = text.slice(Math.max(0, position - 2), position);
  const after = text.slice(position, position + 2);
  return (
    (/[\p{L}\p{N}]$/u.test(before) && /^[\p{L}\p{N}]/u.test(after)) ||
    // "11|:00", "2|.0", "11:|00" and "2.|0"
    (/\d$/.test(before) && /^[:.,]\d/.test(after)) ||
    (/\d[:.,]$/.test(before) && /^\d/.test(after))
  );
}
