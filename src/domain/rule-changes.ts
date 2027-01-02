import type { RuleChange, RuleSide, TextPart } from "../rule-updates/contract.ts";
import { sha256 } from "./hash.ts";
import { type HouseRules, parseHeading, type Section } from "./house-rules.ts";
import { FENCE, type Passage, splitSegments } from "./passages.ts";
import { stripMarkdown } from "./text.ts";

/** One rule of a version, as the comparison and the pages need it. */
export type Rule = {
  /** The SHA-256 of the normalized text. The section is not in it. */
  key: string;
  /** The heading of each section that has the rule, in the order of the document. */
  section: string;
  text: string;
  /** The paragraph or list item around the rule. Null if the rule is the complete item. */
  context: string | null;
};

// "2." and "b)". A new item at the top of a numbered list gives each item below it a new number.
const LIST_NUMBER = /^(?:\d+|[a-z])[.)]\s+/i;
const STARTS_ITEM = /^\s*(?:(?:[-*+]|\d+[.)]|[a-z][.)])\s+|•)/i;

// Each change shows its context. A long block without an empty line would make a very large list.
const MAX_CONTEXT_LENGTH = 2000;
// The source controls these sizes, and all requests wait for a comparison. The annex files have 36 and
// 41 rules, with 12,000 characters at most. A document with 300 list items of two sentences has 600
// rules and about 91,000 characters.
const MAX_RULES = 700;
const MAX_RULES_LENGTH = 150_000;
const HEADING_SEPARATOR = " · ";
// The pairs and the word marks are for display only. So one comparison has a budget for each of them.
// Above it, the changes come without pairs, or with one mark for the complete changed part.
const MAX_PAIR_WORDS = 500_000;
const MAX_WORD_TABLE = 40_000;
const MAX_WORD_TABLES = 500_000;
// A person cannot read a text with more parts, and each part makes the list larger.
const MAX_PARTS = 20;
const MIN_SHARED_WORDS = 0.5;

/**
 * Lists the rules of a version in the order of the document. Returns null if the version has too many
 * rules, or too much text, for a comparison.
 */
export function listRules({ sections }: HouseRules): Rule[] | null {
  // The rules contain the text of the sections. This check costs nothing for a very large document.
  const sourceLength = sections.reduce((sum, { text }) => sum + text.length, 0);
  if (sourceLength > MAX_RULES_LENGTH) return null;
  const rules: Rule[] = [];
  const left = { rules: MAX_RULES, length: MAX_RULES_LENGTH };
  for (const section of sections) {
    const added = listSectionRules(section, left);
    if (added === null) return null;
    rules.push(...added);
  }
  const headings = new Map<string, Set<string>>();
  for (const { key, section } of rules) {
    headings.set(key, (headings.get(key) ?? new Set()).add(section));
  }
  const joined = new Map(
    [...headings].map(([key, names]) => [key, [...names].join(HEADING_SEPARATOR)]),
  );
  return rules.map((rule) => ({ ...rule, section: joined.get(rule.key)! }));
}

/**
 * The headings of a rule without their order. The order of the sections is no change, so two texts with
 * the same headings are equal.
 */
export const headingsKey = (section: string) =>
  section.includes(HEADING_SEPARATOR)
    ? section.split(HEADING_SEPARATOR).toSorted().join(HEADING_SEPARATOR)
    : section;

/**
 * Makes one line of plain text, without the characters that a person cannot see. The source of the
 * house rules controls the text, and such a character can add a line or hide a word.
 */
export function toPlainLine(text: string): string {
  return withoutHiddenCharacters(text).replace(/\s+/g, " ").trim();
}

/**
 * Keeps the line ends and the tabs. `\s` also has U+FEFF, which is not a space for a person.
 *
 * It keeps 4 marks of a run of combining marks. The normalization sorts a run, and that needs quadratic
 * time. No usual text has more marks on one letter, so the cut is a smaller change than a new reason to
 * refuse a version.
 */
const withoutHiddenCharacters = (text: string) =>
  text.replace(/(?![\n\r\t])\p{C}/gu, "").replace(/(\p{M}{4})\p{M}+/gu, "$1");

/** The rules and the characters that the version can still have. */
type RuleBudget = { rules: number; length: number };

/** Returns null if the section has more rules or more text than the budget has left. */
function listSectionRules({ name, text: markdown }: Section, left: RuleBudget): Rule[] | null {
  // The private characters also go here, because `protectCode` needs them.
  const text = protectCode(withoutHiddenCharacters(markdown));
  const section = toPlainLine(name);
  const findContext = contextFinder(text);
  // All items of a list refer to one introduction. A list can have hundreds of items.
  const introductions = new Map<Passage, RuleText>();
  // `splitPassages` leaves out a deeper heading, because no question comes from it. Here it is a rule:
  // "Weekdays" above "Open from 8 AM" decides when that rule applies.
  const passages = splitSegments(text).filter(
    ({ isIntroduction, isHeading }) => isHeading || !isIntroduction,
  );
  const rules: Rule[] = [];
  for (const passage of passages) {
    const { shown, normalized } = completeText(passage, introductions);
    // A line such as "---" divides the page. It is no rule.
    if (!/[\p{L}\p{N}]/u.test(normalized)) continue;
    const context = passage.isHeading ? null : findContext(passage);
    // A short introduction can make the text of hundreds of items long, so the length of the source is
    // not sufficient. This check comes before the expensive work on the text.
    left.rules -= 1;
    left.length -= section.length + shown.length + (context?.length ?? 0);
    if (left.rules < 0 || left.length < 0) return null;
    rules.push({
      key: sha256(restoreCode(normalized)),
      section,
      text: restoreCode(shown),
      context: context && restoreCode(context),
    });
  }
  return rules;
}

/** A rule text as the guest sees it, and its form for the comparison. */
type RuleText = { shown: string; normalized: string };

/** The complete rule with its introductions, without the numbers of the list items. */
function completeText(
  { text, introduction }: Passage,
  introductions: Map<Passage, RuleText>,
): RuleText {
  const shown = withoutNumber(text);
  const own = { shown, normalized: normalizeRule(shown) };
  if (!introduction) return own;
  const start = introductions.get(introduction) ?? completeText(introduction, introductions);
  introductions.set(introduction, start);
  return {
    shown: `${start.shown} ${own.shown}`,
    normalized: `${start.normalized} ${own.normalized}`,
  };
}

const withoutNumber = (text: string) => text.replace(LIST_NUMBER, "");

/**
 * The form of a rule text without Markdown marks for the comparison. Two texts with the same form say
 * the same to a guest. It keeps the capital letters, because a Wi-Fi name with another letter case is
 * another name. So it cannot use `normalizeText`.
 */
export function normalizeRule(text: string): string {
  // The spaces around the cells of a table are format.
  return normalizeCharacters(text).replace(/\|/g, " | ").replace(/\s+/g, " ").trim();
}

function normalizeCharacters(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-");
}

// ---------------------------------------------------------------------------
// Code
// ---------------------------------------------------------------------------

// Each character that `stripMarkdown` or the normalization changes. In code, for example in the code
// of a gate, it is a part of the value. A private character stands for it until the text is complete.
// The mark of a list item, such as "1)" or "+", needs a space after it. So a protected space keeps it.
const CODE_CHARACTERS =
  " \t\u00A0•*_`|\u2010\u2011\u2012\u2013\u2014\u2015\u2212\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F";
const PRIVATE_START = 0xe000;
const CODE_CHARACTER = new RegExp(`[${CODE_CHARACTERS}]`, "g");
const PRIVATE_CHARACTER = new RegExp(
  `[\\u{e000}-\\u{${(PRIVATE_START + CODE_CHARACTERS.length - 1).toString(16)}}]`,
  "gu",
);

/** The spaces at the two ends are format: an indentation, or the space next to a backtick. */
function protectCharacters(code: string): string {
  const value = code.trim();
  return code.replace(value, () =>
    value.replace(CODE_CHARACTER, (character) =>
      String.fromCharCode(PRIVATE_START + CODE_CHARACTERS.indexOf(character)),
    ),
  );
}

const restoreCode = (text: string) =>
  text.replace(
    PRIVATE_CHARACTER,
    (character) => CODE_CHARACTERS[character.charCodeAt(0) - PRIVATE_START]!,
  );

/** Protects the characters in the inline code and in the code blocks of a section. */
function protectCode(markdown: string): string {
  const result: string[] = [];
  let block: string[] = [];
  const closeBlock = () => {
    if (block.length > 0) result.push(protectInlineCode(block.join("\n")));
    block = [];
  };
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const [, marks, language] = FENCE.exec(line) ?? [];
    if (fence !== null) {
      const isEnd = marks?.startsWith(fence) && language!.trim() === "";
      if (isEnd) fence = null;
      result.push(isEnd ? line : protectCharacters(line));
    } else if (marks !== undefined) {
      closeBlock();
      fence = marks;
      result.push(line);
    } else {
      // Inline code can continue on the next line, but not in the next paragraph or list item.
      if (line.trim() === "" || STARTS_ITEM.test(line) || parseHeading(line)) closeBlock();
      block.push(line);
    }
  }
  closeBlock();
  return result.join("\n");
}

/** Code starts at a run of backticks and ends at the next run with the same length. */
function protectInlineCode(text: string): string {
  const runs = [...text.matchAll(/`+/g)].map(({ 0: { length }, index }) => ({ index, length }));
  // The next run of each length, from the end. A search at each mark needs quadratic time.
  const nextOfLength = new Map<number, number>();
  const ends: (number | undefined)[] = [];
  for (let run = runs.length - 1; run >= 0; run--) {
    ends[run] = nextOfLength.get(runs[run]!.length);
    nextOfLength.set(runs[run]!.length, run);
  }
  let result = "";
  let done = 0;
  for (let run = 0; run < runs.length; run++) {
    const end = ends[run];
    if (end === undefined) continue;
    const start = runs[run]!.index + runs[run]!.length;
    result += text.slice(done, start) + protectCharacters(text.slice(start, runs[end]!.index));
    done = runs[end]!.index;
    run = end;
  }
  return result + text.slice(done);
}

/**
 * Finds the paragraph or list item of each rule. The caller gives the rules in the order of the
 * text. A rule with an introduction is always a complete list item or a table row.
 */
function contextFinder(text: string): (passage: Passage) => string | null {
  const items = splitItems(text);
  let index = 0;
  // The end of the last sentence in the item. A search from the start of a long paragraph for each of
  // its sentences needs quadratic time.
  let end = 0;
  return ({ text: sentence, introduction }) => {
    if (introduction) return null;
    for (; index < items.length; index++, end = 0) {
      const start = items[index]!.indexOf(sentence, end);
      if (start === -1) continue;
      end = start + sentence.length;
      break;
    }
    const item = items[index];
    if (item === undefined || item === sentence || item.length > MAX_CONTEXT_LENGTH) return null;
    return withoutNumber(item);
  };
}

/** Splits the Markdown of a section into paragraphs and list items, without the Markdown marks. */
function splitItems(text: string): string[] {
  const items: string[][] = [];
  let isOpen = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      isOpen = false;
      continue;
    }
    const isHeading = parseHeading(line) !== null;
    if (!isOpen || isHeading || STARTS_ITEM.test(line)) items.push([]);
    items.at(-1)!.push(line);
    isOpen = !isHeading;
  }
  return items.map((lines) => stripMarkdown(lines.join("\n")));
}

/**
 * Compares the rules of two versions. First come the changes with a new text, in the order of the
 * new version. Then come the rules that are gone, in the order of the old version.
 */
export function compareRules(before: readonly Rule[], now: readonly Rule[]): RuleChange[] {
  const removed = withoutKeysOf(before, now);
  const added = withoutKeysOf(now, before);
  const headings = { before: headingsIn(before), now: headingsIn(now) };
  const pairs = pairRules(removed, added, headings);
  const paired = new Set(pairs.values());
  const tables = { left: MAX_WORD_TABLES };
  return [
    ...added.map((rule) => toChange(pairs.get(rule) ?? null, rule, tables)),
    ...removed.filter((rule) => !paired.has(rule)).map((rule) => toChange(rule, null, tables)),
  ];
}

/** The rules whose key is not in the other version. A text that is there two times comes once. */
function withoutKeysOf(rules: readonly Rule[], others: readonly Rule[]): Rule[] {
  const seen = new Set(others.map(({ key }) => key));
  return rules.filter(({ key }) => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function toChange(before: Rule | null, now: Rule | null, tables: TableBudget): RuleChange {
  const marks = before && now ? markWords(before.text, now.text, tables) : null;
  return {
    before: before && toSide(before, marks?.before),
    now: now && toSide(now, marks?.now),
  };
}

function toSide({ key, section, text, context }: Rule, parts?: TextPart[]): RuleSide {
  return { ruleKey: key, section, parts: parts ?? [{ text, changed: false }], context };
}

// ---------------------------------------------------------------------------
// Pairs, for display only
// ---------------------------------------------------------------------------

type RuleWords = { rule: Rule; words: string[] };

/** The rules that the app compares with each other for pairs. */
type PairGroup = { olds: RuleWords[]; news: RuleWords[] };

const headingOf = ({ section }: Rule) => headingsKey(section);
const headingsIn = (rules: readonly Rule[]) => new Set(rules.map(headingOf));

/**
 * Returns the old rule of each new rule that has one. First come the pairs below one heading. Then come
 * the pairs between a heading that is gone and a new heading, because a section can get another name.
 * Two headings that stay are two subjects: "It opens at 8 AM" can be the pool or the gym.
 */
function pairRules(
  removed: readonly Rule[],
  added: readonly Rule[],
  headings: { before: ReadonlySet<string>; now: ReadonlySet<string> },
): Map<Rule, Rule> {
  const withWords = (rule: Rule): RuleWords => ({
    rule,
    words: normalizeRule(rule.text).split(" "),
  });
  const olds = removed.map(withWords);
  const news = added.map(withWords);
  const newsByHeading = Map.groupBy(news, ({ rule }) => headingOf(rule));
  const groups = [...Map.groupBy(olds, ({ rule }) => headingOf(rule))].map(([heading, group]) => ({
    olds: group,
    news: newsByHeading.get(heading) ?? [],
  }));
  const work = countWork(groups);
  if (work > MAX_PAIR_WORDS) return new Map();
  const pairs = new Map(groups.flatMap(pairGroup));

  // A rule below a heading that is not in the other version has no pair from the first step.
  const renamed: PairGroup = {
    olds: olds.filter(({ rule }) => !headings.now.has(headingOf(rule))),
    news: news.filter(({ rule }) => !headings.before.has(headingOf(rule))),
  };
  if (work + countWork([renamed]) > MAX_PAIR_WORDS) return pairs;
  for (const [now, before] of pairGroup(renamed)) pairs.set(now, before);
  return pairs;
}

/** The compared words: the app compares each old rule with each new rule of its group. */
function countWork(groups: readonly PairGroup[]): number {
  const countWords = (rules: readonly RuleWords[]) =>
    rules.reduce((sum, { words }) => sum + words.length, 0);
  return groups.reduce(
    (sum, { olds, news }) => sum + olds.length * countWords(news) + news.length * countWords(olds),
    0,
  );
}

type Candidate = { before: Rule; now: Rule; score: number };

/** The best pair comes first. Two candidates with the same score are uncertain and make no pair. */
function pairGroup({ olds, news }: PairGroup): [now: Rule, before: Rule][] {
  const candidates: Candidate[] = [];
  for (const { rule: before, words } of olds) {
    for (const other of news) {
      const score = sharedWords(words, other.words);
      if (score >= MIN_SHARED_WORDS) candidates.push({ before, now: other.rule, score });
    }
  }
  const byScore = Map.groupBy(candidates, ({ score }) => score);
  const closed = new Set<Rule>();
  const pairs: [Rule, Rule][] = [];
  for (const score of [...byScore.keys()].toSorted((a, b) => b - a)) {
    const open = byScore
      .get(score)!
      .filter(({ before, now }) => !closed.has(before) && !closed.has(now));
    const uses = new Map<Rule, number>();
    for (const rule of open.flatMap(({ before, now }) => [before, now])) {
      uses.set(rule, (uses.get(rule) ?? 0) + 1);
      closed.add(rule);
    }
    for (const { before, now } of open) {
      if (uses.get(before) === 1 && uses.get(now) === 1) pairs.push([now, before]);
    }
  }
  return pairs;
}

/** The number of common words divided by the larger word count. */
function sharedWords(first: readonly string[], second: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const word of first) counts.set(word, (counts.get(word) ?? 0) + 1);
  let common = 0;
  for (const word of second) {
    const count = counts.get(word) ?? 0;
    if (count === 0) continue;
    common++;
    counts.set(word, count - 1);
  }
  return common / Math.max(first.length, second.length);
}

// ---------------------------------------------------------------------------
// Word marks
// ---------------------------------------------------------------------------

/** The number of table cells that one comparison can still calculate. */
type TableBudget = { left: number };

/** Marks the words of each text that the other text does not have at that place. */
export function markWords(
  before: string,
  now: string,
  tables: TableBudget = { left: MAX_WORD_TABLE },
): { before: TextPart[]; now: TextPart[] } {
  const oldWords = before.split(" ");
  const newWords = now.split(" ");
  const olds = oldWords.map(normalizeCharacters);
  const news = newWords.map(normalizeCharacters);
  const ends = commonEnds(olds, news);
  const mark = (common: [number, number][]) => ({
    before: toParts(oldWords, new Set(common.map(([index]) => index))),
    now: toParts(newWords, new Set(common.map(([, index]) => index))),
  });
  const marks = mark([...ends.common, ...commonMiddle(olds, news, ends, tables)]);
  const isReadable = Math.max(marks.before.length, marks.now.length) <= MAX_PARTS;
  return isReadable ? marks : mark(ends.common);
}

type CommonEnds = { start: number; end: number; common: [number, number][] };

/** The equal words at the start and at the end of the two texts. */
function commonEnds(before: readonly string[], now: readonly string[]): CommonEnds {
  const common: [number, number][] = [];
  const shorter = Math.min(before.length, now.length);
  let start = 0;
  while (start < shorter && before[start] === now[start]) common.push([start, start++]);
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === now.at(-1 - end)) {
    end++;
    common.push([before.length - end, now.length - end]);
  }
  return { start, end, common };
}

/** The positions of the longest common list of words between the two ends. */
function commonMiddle(
  before: readonly string[],
  now: readonly string[],
  { start, end }: CommonEnds,
  tables: TableBudget,
): [number, number][] {
  const common: [number, number][] = [];
  const rows = before.length - start - end;
  const columns = now.length - start - end;
  // Two very long texts then show one changed part in the middle.
  if (rows * columns > Math.min(MAX_WORD_TABLE, tables.left)) return common;
  tables.left -= rows * columns;

  // lengths[row][column] is the length of the longest common list from this position to the end.
  const lengths = Array.from({ length: rows + 1 }, () => new Uint16Array(columns + 1));
  for (let row = rows - 1; row >= 0; row--) {
    for (let column = columns - 1; column >= 0; column--) {
      lengths[row]![column] =
        before[start + row] === now[start + column]
          ? lengths[row + 1]![column + 1]! + 1
          : Math.max(lengths[row + 1]![column]!, lengths[row]![column + 1]!);
    }
  }
  for (let row = 0, column = 0; row < rows && column < columns;) {
    if (before[start + row] === now[start + column]) {
      common.push([start + row++, start + column++]);
    } else if (lengths[row + 1]![column]! >= lengths[row]![column + 1]!) row++;
    else column++;
  }
  return common;
}

/** The parts together are the text. A space next to a changed word stays in the unchanged part. */
function toParts(words: readonly string[], unchanged: ReadonlySet<number>): TextPart[] {
  const parts: TextPart[] = [];
  for (const [index, word] of words.entries()) {
    const changed = !unchanged.has(index);
    const last = parts.at(-1);
    if (last?.changed === changed) last.text += ` ${word}`;
    else if (last && changed) {
      last.text += " ";
      parts.push({ text: word, changed });
    } else parts.push({ text: last ? ` ${word}` : word, changed });
  }
  return parts;
}
