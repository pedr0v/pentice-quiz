import { parseHeading, type Section } from "./house-rules.ts";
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

/**
 * One rule: a sentence, or a bullet with the introduction of its list, "Not allowed:" before
 * "Pets". All bullets refer to one introduction. A copy in each bullet needs quadratic memory.
 */
export type Passage = { text: string; introduction: Passage | null };

/** A part of a section with its normalized text, so many quotes can use one preparation. */
export type Segment = Passage & {
  introduction: Segment | null;
  normalized: string;
  /** The length of the complete rule, stored or normalized. The larger one counts. */
  length: number;
  /** True for the introduction itself. It is not a rule without a bullet. */
  isIntroduction: boolean;
  /** True for a subheading. It names the rules below it. */
  isHeading: boolean;
};

// The largest values of the two annex files are 11 sections, a heading of 22 characters, 8 rules
// in a section and a rule of 167 characters. The cost of a document grows with each of them: a
// section needs LLM calls, and each question about a rule stores its heading and its text.
// The lengths apply to the normalized text also: NFKC makes 18 characters from one U+FDFA.
const MAX_SECTIONS = 100;
const MAX_HEADING_LENGTH = 200;
const MAX_RULES_PER_SECTION = 500;
const MAX_RULE_LENGTH = 2000;

/** The reason why the app cannot use the document, or null. */
export function findLimitProblem(sections: readonly Section[]): string | null {
  if (sections.length > MAX_SECTIONS) {
    return `The document has more than ${MAX_SECTIONS} sections.`;
  }
  for (const { name, text } of sections) {
    const place = `The section "${name.slice(0, 80)}" has`;
    if (longerLength(name, normalizeText(name)) > MAX_HEADING_LENGTH) {
      return `${place} a heading with more than ${MAX_HEADING_LENGTH} characters.`;
    }
    const segments = splitSegments(text);
    // An introduction without its bullet and a subheading are no rules.
    if (segments.filter(isRule).length > MAX_RULES_PER_SECTION) {
      return `${place} more than ${MAX_RULES_PER_SECTION} rules.`;
    }
    // The rule of a bullet includes its introductions, so a long introduction also fails here.
    if (segments.some(({ length }) => length > MAX_RULE_LENGTH)) {
      return `${place} a rule with more than ${MAX_RULE_LENGTH} characters.`;
    }
  }
  return null;
}

/** The normalized text can also be shorter: it loses the marks that NFKC makes from U+FF0A. */
const longerLength = (text: string, normalized: string) => Math.max(text.length, normalized.length);

/** Splits the Markdown text of a section into rules. */
export function splitPassages(text: string): Passage[] {
  return splitSegments(text).filter(isRule);
}

const isRule = ({ isIntroduction, isHeading }: Segment) => !isIntroduction && !isHeading;

/** The complete rule, with all its introductions. */
export function passageText({ text, introduction }: Passage): string {
  return introduction ? `${passageText(introduction)} ${text}` : text;
}

/** Splits the text of a section and prepares each part for the search of `findRules`. */
export function splitSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  // The introductions around the current line, the outer list first.
  const open: { indent: number; segment: Segment }[] = [];
  for (const lines of splitBlocks(text)) {
    // A paragraph closes all lists. A bullet closes the lists of its own level and deeper.
    const indent = LIST_ITEM.test(lines[0]!) ? lines[0]!.search(/\S/) : -1;
    while (open.length > 0 && open.at(-1)!.indent >= indent) open.pop();

    const heading = parseHeading(lines[0]!);
    const block = stripMarkdown(heading?.name ?? lines.join("\n"));
    const introduction = open.at(-1)?.segment ?? null;
    if (introduction) introduction.isIntroduction = true;
    // The introduction applies to the complete bullet, so the bullet stays in one part.
    for (const part of introduction ? [block] : splitSentences(block)) {
      const normalized = normalizeText(part);
      segments.push({
        text: part,
        normalized,
        introduction,
        length: (introduction ? introduction.length + 1 : 0) + longerLength(part, normalized),
        isIntroduction: false,
        isHeading: heading !== null,
      });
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

/** The form of a quote that `findRules` needs. */
export function normalizeQuote(quote: string): string {
  return normalizeText(quote.replace(HEADING_MARKS, ""));
}

/**
 * Finds the complete rules around a normalized quote. A quote can omit a "not" that comes before
 * it, so the app never uses the quote itself. Returns null if the quote is not in the section, or
 * if it starts or ends inside a word, a number or a time.
 */
export function findRules(segments: readonly Segment[], wanted: string): Segment[] | null {
  const around = findAround(segments, wanted);
  if (around) {
    // A bullet already includes its introduction.
    const rules = around.filter(({ isIntroduction }) => !isIntroduction);
    return rules.length > 0 ? rules : around;
  }
  // The text has the introduction only one time, but the rule of each bullet includes it.
  const whole = findAcrossIntroduction(segments, wanted);
  return whole && [whole];
}

/** Finds the first bullet for which the quote starts in the introduction and ends in the bullet. */
function findAcrossIntroduction(segments: readonly Segment[], wanted: string): Segment | null {
  // Only the end of an introduction can touch the quote. `cutsToken` reads 2 more characters.
  const endLength = wanted.length + 2;
  const ends = new Map<Segment, string>();
  for (const segment of segments) {
    const before = segment.introduction && ends.get(segment.introduction);
    const rule = before ? `${before} ${segment.normalized}` : segment.normalized;
    // A quote that is complete before the bullet belongs to the introduction.
    const firstStart = before ? Math.max(0, before.length + 2 - wanted.length) : 0;
    if (before && findStart(rule, wanted, firstStart) !== -1) return segment;
    if (segment.isIntroduction) ends.set(segment, rule.slice(-endLength));
  }
  return null;
}

/** Returns the parts that the quote touches, or null if it is not there. */
function findAround(segments: readonly Segment[], wanted: string): Segment[] | null {
  const start = findStart(segments.map(({ normalized }) => normalized).join(" "), wanted);
  if (start === -1) return null;
  const end = start + wanted.length;
  let offset = 0;
  return segments.filter(({ normalized }) => {
    const partStart = offset;
    offset += normalized.length + 1; // One space is between two parts.
    return partStart < end && partStart + normalized.length > start;
  });
}

/** The position of the quote as complete words, or -1. */
function findStart(text: string, wanted: string, from = 0): number {
  let start = text.indexOf(wanted, from);
  while (start !== -1 && (cutsToken(text, start) || cutsToken(text, start + wanted.length))) {
    start = text.indexOf(wanted, start + 1);
  }
  return start;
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
