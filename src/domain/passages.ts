import { type HouseRules, parseHeading } from "./house-rules.ts";
import { normalizeText, stripMarkdown } from "./text.ts";

const HEADING_MARKS = /^ {0,3}#{1,6}[ \t]/gm;
// The marks "-", "1." and "a)" need a space after them. Text from a word processor has "•".
const LIST_ITEM = /^\s*(?:(?:[-*+]|\d+[.)]|[a-z][.)])\s+|•)/i;
// The line below the header row of a table, for example "| --- | :-: |".
const TABLE_LINE = /^(?=[^\n]*\|)(?=[^\n]*-)[ \t|:-]+$/gm;
// The start or the end of a code block. The text after the opening marks is the language. The
// lookahead stops a new match at each mark, which needs quadratic time on many marks.
export const FENCE = /^\s*(`{3,}(?!`)|~{3,}(?!~))([^`]*)$/;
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
 * One rule: a sentence, a bullet with the introduction of its list ("Not allowed:" before "Pets"),
 * or a table row with the header row. A row such as "| Studio | $20 | $35 |" says nothing alone. A
 * table has an introduction too, so its rows have it before the header row. All bullets refer to one
 * introduction. A copy in each bullet needs quadratic memory.
 */
export type Passage = { text: string; introduction: Passage | null };

/** A part of a section with its normalized text, so many quotes can use one preparation. */
export type Segment = Passage & {
  introduction: Segment | null;
  normalized: string;
  /** The length of the complete rule, stored or normalized. The larger one counts. */
  length: number;
  /** True for the introduction itself, or for a header row. It is not a rule without a bullet. */
  isIntroduction: boolean;
  /** True for a subheading. It names the rules below it. */
  isHeading: boolean;
};

// The largest values of the two annex files are 11 sections, a title of 45 characters, 8 rules
// in a section and a rule of 167 characters. The cost of a document grows with each of them: a
// section needs LLM calls, and each question about a rule stores its heading and its text.
// The lengths apply to the normalized text also: NFKC makes 18 characters from one U+FDFA.
const MAX_SECTIONS = 100;
const MAX_HEADING_LENGTH = 200;
const MAX_RULES_PER_SECTION = 500;
const MAX_RULE_LENGTH = 2000;

/** The reason why the app cannot use the document, or null. */
export function findLimitProblem({ title, sections }: HouseRules): string | null {
  // Each invite shows the title as the name of the building.
  if (longerLength(title, normalizeText(title)) > MAX_HEADING_LENGTH) {
    return `The document has a title with more than ${MAX_HEADING_LENGTH} characters.`;
  }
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
  const close = (indent: number) => {
    while (open.length > 0 && open.at(-1)!.indent >= indent) open.pop();
  };
  let header: Segment | null = null;
  // The introduction in the block directly above, for example "Not allowed:".
  let above: Segment | null = null;
  for (const { lines, table, indent } of splitBlocks(text)) {
    // A paragraph closes all lists. A bullet closes the lists of its own level and deeper.
    // A table directly below an introduction belongs to it, also without an indentation.
    const isIntroduced = table === "header" && above !== null;
    if (table !== "row" && !isIntroduced) close(indent);
    const introduction = table === "row" ? header : (open.at(-1)?.segment ?? null);
    if (isIntroduced) close(indent);

    const heading = parseHeading(lines[0]!.text);
    const content = stripMarkdown(heading?.name ?? joinLines(lines));
    const toSegments = (part: string, introducedBy: Segment | null): Segment[] => {
      if (introducedBy) introducedBy.isIntroduction = true;
      // The introduction applies to the complete bullet, so the bullet stays in one part.
      const sentences = introducedBy || table ? [part] : splitSentences(part);
      return sentences.map((sentence) => {
        const normalized = normalizeText(sentence);
        const before = introducedBy ? introducedBy.length + 1 : 0;
        return {
          text: sentence,
          normalized,
          introduction: introducedBy,
          length: before + longerLength(sentence, normalized),
          isIntroduction: false,
          isHeading: heading !== null,
        };
      });
    };
    let parts = toSegments(content, introduction);
    // The lines of a code block often have no sentence ends. Each line of a long one is one rule.
    // Any other text divides only at a sentence end, because a part can lose the "not".
    if (parts.some(({ length }) => length > MAX_RULE_LENGTH)) {
      let codeIntroduction = introduction;
      parts = splitCodeLines(lines).flatMap((group) => {
        const groupText = stripMarkdown(joinLines(group));
        if (groupText === "") return [];
        if (group[0]!.kind === "code") return toSegments(groupText, codeIntroduction);
        const prose = toSegments(groupText, introduction);
        codeIntroduction = groupText.endsWith(":") ? prose.at(-1)! : introduction;
        return prose;
      });
    }
    // A push with many arguments can use more stack than the process has.
    for (const part of parts) segments.push(part);
    const last = segments.at(-1);
    if (table !== "row") header = table === "header" ? last! : null;
    above = !table && content.endsWith(":") ? last! : null;
    if (above) open.push({ indent, segment: above });
  }
  return segments;
}

type Line = { text: string; kind: "prose" | "fence" | "code" };

type Block = {
  lines: Line[];
  /**
   * The indentation of a list item or of an indented table. A table directly below a list item has the
   * indentation of the item. All other blocks have -1.
   */
  indent: number;
  table?: "header" | "row";
};

const joinLines = (lines: readonly Line[]) => lines.map(({ text }) => text).join("\n");

/** Marks the lines of the code blocks. A code block without an end includes the rest of the text. */
function markCode(text: string): Line[] {
  let fence: string | null = null;
  return text.split(/\r?\n/).map((line) => {
    const [, marks, language] = FENCE.exec(line) ?? [];
    if (marks !== undefined && fence === null) {
      fence = marks;
      return { text: line, kind: "fence" };
    }
    // The end has the same marks as the start, and no other text.
    if (fence !== null && marks?.startsWith(fence) && language!.trim() === "") {
      fence = null;
      return { text: line, kind: "fence" };
    }
    return { text: line, kind: fence === null ? "prose" : "code" };
  });
}

/** Each code line is alone. The lines of the text before or after the code stay together. */
function splitCodeLines(lines: readonly Line[]): Line[][] {
  const groups: Line[][] = [];
  let isInProse = false;
  for (const line of lines) {
    if (line.kind === "prose" && isInProse) groups.at(-1)!.push(line);
    else if (line.kind !== "fence") groups.push([line]);
    isInProse = line.kind === "prose";
  }
  return groups;
}

/** A block is one paragraph, one list item, one subheading or one table row. */
function splitBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let isOpen = false;
  let isInTable = false;
  for (const line of markCode(text)) {
    if (line.text.trim() === "") {
      isOpen = isInTable = false;
      continue;
    }
    if (isOpen && !isInTable && line.text.search(TABLE_LINE) !== -1) {
      // The line above is the header row. It can follow a paragraph without an empty line.
      const above = blocks.at(-1)!;
      const header = above.lines.pop()!;
      const isAlone = above.lines.length === 0;
      if (isAlone) blocks.pop();
      const indent = isAlone ? header.text.search(/\S/) || -1 : above.indent;
      blocks.push({ lines: [header], indent, table: "header" });
      isInTable = true;
      continue;
    }
    const isHeading = parseHeading(line.text) !== null;
    const isListItem = LIST_ITEM.test(line.text);
    isInTable &&= !isHeading && !isListItem && line.text.includes("|");
    if (isInTable) {
      blocks.push({ lines: [line], indent: -1, table: "row" });
      continue;
    }
    if (!isOpen || isHeading || isListItem || blocks.at(-1)!.table) {
      blocks.push({ lines: [], indent: isListItem ? line.text.search(/\S/) : -1 });
    }
    blocks.at(-1)!.lines.push(line);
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

/** The form of a quote that `findRules` needs. The segments have no heading mark and no table line. */
export function normalizeQuote(quote: string): string {
  return normalizeText(quote.replace(HEADING_MARKS, "").replace(TABLE_LINE, ""));
}

// The normalized text of an ellipsis is three periods. The period of ".50" is a part of the number.
const START_MARKS = /^(?:["' ]|\.{2,}|\.(?!\d))+/;
// The lookbehind stops a new match at each mark, which needs quadratic time on many marks.
const END_MARKS = /(?<!["'. ])["'. ]+$/;

/**
 * A model cuts a sentence and adds a period or an ellipsis, or puts quotation marks around the quote.
 * The app reads the complete rule and not the quote, so these marks at the two ends decide nothing.
 */
export function withoutEndMarks(normalized: string): string {
  return normalized.replace(START_MARKS, "").replace(END_MARKS, "");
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
