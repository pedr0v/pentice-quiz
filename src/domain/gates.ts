import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { type Candidate, candidateSchema } from "./candidate.ts";
import { findSection, type Section } from "./house-rules.ts";
import { canonicalText, unsupportedNumbers } from "./numbers.ts";
import {
  findRules,
  isRule,
  normalizeQuote,
  passageText,
  type Segment,
  splitSegments,
  withoutEndMarks,
} from "./passages.ts";
import type { QuestionKeys } from "./question.ts";
import { normalizeText } from "./text.ts";

/** The gates in the order in which a question passes them. */
export const GATES = ["schema", "grounding", "numbers", "duplicate", "verifier"] as const;
export type Gate = (typeof GATES)[number];

export type GateFailure = { ok: false; gate: Gate; reason: string };
export type GatePass = { ok: true; candidate: Candidate; section: Section };

// A shorter quote, such as "10:00 PM" or "the building", occurs in many rules.
// It proves nothing.
const MIN_QUOTE_LENGTH = 12;
const MIN_QUOTE_WORDS = 3;
// A quote over many bullets repeats their introduction for each bullet, and the bank, the verifier
// and each page get the result. The limit permits two rules of the maximum length.
const MAX_PASSAGE_LENGTH = 4000;

/** One line for the front desk page, for example "options: Too small". */
const describeIssues = ({ issues }: z.ZodError): string =>
  issues.map(({ path, message }) => `${path.join(".") || "question"}: ${message}`).join("; ");

/** Gates 1 to 3. They need no LLM, so the same input always gives the same result. */
export function runDeterministicGates(
  raw: unknown,
  sections: readonly Section[],
): GatePass | GateFailure {
  const parsed = candidateSchema.safeParse(raw);
  if (!parsed.success) return fail("schema", describeIssues(parsed.error));

  const section = findSection(sections, parsed.data.section);
  if (!section) return fail("schema", `Unknown section: ${parsed.data.section}`);

  const grounding = groundQuotes(parsed.data.quotes, section);
  if (!grounding.ok) return fail("grounding", grounding.reason);
  // The next gates, the bank and the guest get the complete sentences.
  const candidate = { ...parsed.data, quotes: grounding.passages };

  const numbersError = checkNumbers(candidate, section);
  if (numbersError) return fail("numbers", numbersError);

  return { ok: true, candidate, section };
}

/**
 * Gate 2: each quote is a verbatim part of the named section.
 * Returns the complete sentences around the quotes, without duplicates.
 */
export function groundQuotes(quotes: readonly string[], section: Section): Grounding {
  return groundPrepared(quotes.map(prepareQuote), prepareSection(section));
}

/** A section that the app compares with many quotes. */
export type PreparedSection = Section & { segments: Segment[] };

export function prepareSection(section: Section): PreparedSection {
  return { ...section, segments: splitSegments(section.text) };
}

/** The first section that contains all quotes. It normalizes each quote only one time. */
export function findQuotedSection(
  quotes: readonly string[],
  sections: readonly PreparedSection[],
): PreparedSection | undefined {
  const prepared = quotes.map(prepareQuote);
  return sections.find((section) => groundPrepared(prepared, section).ok);
}

/**
 * True if the stored rules of a question are still the complete rules. The search ignores the period
 * at the end of a quote, so it also finds an old rule inside a rule with a new exception.
 */
export function areSameRules(stored: readonly string[], current: readonly string[]): boolean {
  const toKeys = (rules: readonly string[]) =>
    new Set(rules.map((rule) => withoutEndMarks(normalizeText(rule))));
  return isDeepStrictEqual(toKeys(stored), toKeys(current));
}

type PreparedQuote = { quote: string; wanted: string; isTooShort: boolean };

/** All work that reads the complete quote and needs no section. */
function prepareQuote(quote: string): PreparedQuote {
  const normalized = normalizeQuote(quote);
  const wanted = withoutEndMarks(normalized);
  // The period of a short sentence such as "Pets are ok." counts. More marks prove nothing.
  const length = wanted.length + (/\.["' ]*$/.test(normalized) ? 1 : 0);
  const isTooShort = length < MIN_QUOTE_LENGTH || wanted.split(" ").length < MIN_QUOTE_WORDS;
  return { quote, wanted, isTooShort };
}

type Grounding = { ok: true; passages: string[] } | { ok: false; reason: string };

function groundPrepared(quotes: readonly PreparedQuote[], section: PreparedSection): Grounding {
  const passages = new Set<string>();
  for (const { quote, wanted, isTooShort } of quotes) {
    if (isTooShort) {
      return { ok: false, reason: `The quote is too short: "${quote}"` };
    }
    const rules = findRules(section.segments, wanted);
    if (rules === null) {
      return { ok: false, reason: `The quote is not in the section "${section.name}": "${quote}"` };
    }
    if (isTooLong(rules)) {
      const limit = `more than ${MAX_PASSAGE_LENGTH} characters of rules`;
      return { ok: false, reason: `The quote refers to ${limit}: "${quote}"` };
    }
    passages.add(joinRules(rules));
  }
  return { ok: true, passages: [...passages] };
}

// This check comes first, because the complete text can need more memory than the process has.
const isTooLong = (rules: readonly Segment[]) =>
  rules.reduce((total, { length }) => total + length, 0) > MAX_PASSAGE_LENGTH;
const joinRules = (rules: readonly Segment[]) => rules.map(passageText).join(" ");

/**
 * The complete rule around a quote of the verifier, or null. The verifier copies the rule that
 * decides, so a complete rule can be short, for example "No pets." A short quote that is in two
 * lists, such as "Dogs", does not show which rule decides. A subheading or an introduction alone
 * is no rule.
 */
export function findPassage(quote: string, { segments }: PreparedSection): string | null {
  const { wanted, isTooShort } = prepareQuote(quote);
  if (!/[\p{L}\p{N}]/u.test(wanted)) return null;
  const rules = isTooShort
    ? segments.filter((part) => isRule(part) && withoutEndMarks(part.normalized) === wanted)
    : findRules(segments, wanted);
  if (!rules?.some(isRule) || isTooLong(rules)) return null;
  return isTooShort && rules.length > 1 ? null : joinRules(rules);
}

// "Which two statements are true?" counts the options, not a thing in the rules.
const OPTION_COUNT_WORDS = /\b(which|choose|select|pick|name)( the)? (one|two|three|[1-3])\b/gi;

/**
 * Gate 3: each number of a correct option occurs in the quotes, each number of the prompt occurs in
 * the section, and no wrong option is a true distractor. The carry-over calls it too.
 */
export function checkNumbers(
  {
    prompt,
    options,
    correct,
    quotes,
  }: Pick<Candidate, "prompt" | "options" | "correct" | "quotes">,
  section: Section,
): string | null {
  const invented = unsupportedNumbers(prompt.replace(OPTION_COUNT_WORDS, ""), [section.text]);
  if (invented.length > 0) {
    return `The section does not contain ${invented.join(", ")} from the prompt`;
  }
  for (const index of correct) {
    const missing = unsupportedNumbers(options[index]!, quotes);
    if (missing.length > 0) {
      return `The quotes do not contain ${missing.join(", ")} from the option "${options[index]}"`;
    }
  }
  return findTrueDistractor({ options, correct });
}

const ABOVE = "over|above|(?:more|taller|higher|longer|wider|larger|heavier|older) than";
const BELOW = "under|below|up to|(?:less|fewer|shorter|lower|smaller|lighter|younger) than";
const DUTY = "must|need|cannot|can not|may not|do not|are not";
// One clause about a group: "Guests under 18 must …". A duty or a prohibition of a group is also true
// for a part of the group. A permission or a value ("Dogs up to 15 kg are welcome", "Up to 7 days")
// gives the limit itself, so another number is false. "Only" or a second clause can also give it.
const LIMIT_RULE = new RegExp(
  String.raw`^(?<start>\w+ (?:(?<above>${ABOVE})|${BELOW})) (?<limit>\d+(?:\.\d+)?)` +
    String.raw`(?<rest>(?: \w+){0,2} (?:${DUTY}) (?!.*(?:[,;]|\b(?:only|but|and|while)\b)).+)$`,
);

/**
 * A part of gate 3: "Guests under 16 must …" is no wrong option if "Guests under 18 must …" is correct.
 * It can still reject a good question: the smaller group can have an exception in another rule, or
 * the prompt can ask for the limit itself. The cost is one candidate.
 */
export function findTrueDistractor({
  options,
  correct,
}: Pick<Candidate, "options" | "correct">): string | null {
  const rules = options.map(
    (option) => LIMIT_RULE.exec(canonicalText(option).replace(/\.$/, ""))?.groups,
  );
  const index = rules.findIndex((wrong, position) =>
    correct.some((right) => {
      const rule = rules[right];
      if (!wrong || !rule || correct.includes(position)) return false;
      if (wrong.start !== rule.start || wrong.rest !== rule.rest) return false;
      const difference = Number(wrong.limit) - Number(rule.limit);
      return wrong.above ? difference > 0 : difference < 0;
    }),
  );
  return index === -1 ? null : `The wrong option "${options[index]}" follows from a correct option`;
}

/**
 * Gate 4: a new question must not repeat the prompt or the fact of a question in the bank.
 * The caller records a question only after the verifier accepts it. A rejected question
 * does not block a later candidate about the same fact.
 */
export function createDuplicateGate(bank: readonly QuestionKeys[]) {
  const promptKeys = new Set(bank.map(({ promptKey }) => promptKey));
  const factKeys = new Set(bank.map(({ factKey }) => factKey));
  return {
    check({ promptKey, factKey }: QuestionKeys): string | null {
      if (promptKeys.has(promptKey)) return "The bank has a question with this prompt";
      if (factKeys.has(factKey)) return "The bank has a question about this fact";
      return null;
    },
    record({ promptKey, factKey }: QuestionKeys): void {
      promptKeys.add(promptKey);
      factKeys.add(factKey);
    },
  };
}

export type DuplicateGate = ReturnType<typeof createDuplicateGate>;

function fail(gate: Gate, reason: string): GateFailure {
  return { ok: false, gate, reason };
}
