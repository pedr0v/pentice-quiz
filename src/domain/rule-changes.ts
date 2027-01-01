import type { RuleChange, RuleSide, TextPart } from "../rule-updates/contract.ts";
import { sha256 } from "./hash.ts";
import { type HouseRules, parseHeading, type Section } from "./house-rules.ts";
import { type Passage, splitPassages } from "./passages.ts";
import { stripMarkdown } from "./text.ts";

/** One rule of a version, as the comparison and the pages need it. */
export type Rule = {
  /** The SHA-256 of the normalized text. The section is not in it. */
  key: string;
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
// The largest section of the annex files has 8 rules. Pairs are for display only, so a section with
// a very large number of changes gets none.
const MAX_CANDIDATE_PAIRS = 2500;
const MAX_WORD_TABLE = 40_000;
const MIN_SHARED_WORDS = 0.5;

/** Lists the rules of a version in the order of the document. */
export function listRules({ sections }: HouseRules): Rule[] {
  return sections.flatMap(listSectionRules);
}

function listSectionRules({ name, text }: Section): Rule[] {
  const findContext = contextFinder(text);
  // All items of a list refer to one introduction. A list can have hundreds of items.
  const introductions = new Map<Passage, RuleText>();
  return splitPassages(text).flatMap((passage) => {
    const { shown, normalized } = completeText(passage, introductions);
    // A line such as "---" divides the page. It is no rule.
    if (!/[\p{L}\p{N}]/u.test(normalized)) return [];
    return [{ key: sha256(normalized), section: name, text: shown, context: findContext(passage) }];
  });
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
 * The form of a rule text for the comparison. Two texts with the same form say the same to a guest.
 * It keeps the capital letters, because a Wi-Fi name with another letter case is another name. So
 * it cannot use `normalizeText`.
 */
export function normalizeRule(text: string): string {
  const plain = stripMarkdown(normalizeCharacters(text));
  // The spaces around the cells of a table are format.
  return plain.replace(/\|/g, " | ").replace(/ +/g, " ").trim();
}

function normalizeCharacters(text: string): string {
  return text
    .normalize("NFC")
    // A person cannot see the zero-width characters and the soft hyphen.
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-");
}

/**
 * Finds the paragraph or list item of each rule. The caller gives the rules in the order of the
 * text. A rule with an introduction is always a complete list item or a table row.
 */
function contextFinder(text: string): (passage: Passage) => string | null {
  const items = splitItems(text);
  let index = 0;
  return ({ text: sentence, introduction }) => {
    if (introduction) return null;
    while (index < items.length && !items[index]!.includes(sentence)) index++;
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
  const pairs = pairRules(removed, added);
  const paired = new Set(pairs.values());
  return [
    ...added.map((rule) => toChange(pairs.get(rule) ?? null, rule)),
    ...removed.filter((rule) => !paired.has(rule)).map((rule) => toChange(rule, null)),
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

function toChange(before: Rule | null, now: Rule | null): RuleChange {
  const marks = before && now ? markWords(before.text, now.text) : null;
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

/** Returns the old rule of each new rule that has one. */
function pairRules(removed: readonly Rule[], added: readonly Rule[]): Map<Rule, Rule> {
  const addedBySection = Map.groupBy(added, ({ section }) => section);
  const pairs = new Map<Rule, Rule>();
  for (const [section, olds] of Map.groupBy(removed, (rule) => rule.section)) {
    const news = addedBySection.get(section) ?? [];
    if (olds.length * news.length > MAX_CANDIDATE_PAIRS) continue;
    for (const [now, before] of pairSection(olds, news)) pairs.set(now, before);
  }
  return pairs;
}

type Candidate = { before: Rule; now: Rule; score: number };

/** The best pair comes first. Two candidates with the same score are uncertain and make no pair. */
function pairSection(
  removed: readonly Rule[],
  added: readonly Rule[],
): [now: Rule, before: Rule][] {
  const addedWords = added.map((now) => ({ now, words: wordsOf(now) }));
  const candidates = removed
    .flatMap((before): Candidate[] => {
      const words = wordsOf(before);
      return addedWords.map((other) => ({
        before,
        now: other.now,
        score: sharedWords(words, other.words),
      }));
    })
    .filter(({ score }) => score >= MIN_SHARED_WORDS);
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

const wordsOf = ({ text }: Rule) => normalizeRule(text).split(" ");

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

/** Marks the words of each text that the other text does not have at that place. */
export function markWords(before: string, now: string): { before: TextPart[]; now: TextPart[] } {
  const oldWords = before.split(" ");
  const newWords = now.split(" ");
  const common = commonWords(oldWords.map(normalizeCharacters), newWords.map(normalizeCharacters));
  return {
    before: toParts(oldWords, new Set(common.map(([index]) => index))),
    now: toParts(newWords, new Set(common.map(([, index]) => index))),
  };
}

/** The positions of the longest common list of words in the two texts. */
function commonWords(before: readonly string[], now: readonly string[]): [number, number][] {
  const common: [number, number][] = [];
  const shorter = Math.min(before.length, now.length);
  let start = 0;
  while (start < shorter && before[start] === now[start]) common.push([start, start++]);
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === now.at(-1 - end)) {
    end++;
    common.push([before.length - end, now.length - end]);
  }
  const rows = before.length - start - end;
  const columns = now.length - start - end;
  // Two very long texts then show one changed part in the middle.
  if (rows * columns > MAX_WORD_TABLE) return common;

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
