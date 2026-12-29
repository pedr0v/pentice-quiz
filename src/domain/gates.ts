import type { z } from "zod";
import { type Candidate, candidateSchema } from "./candidate.ts";
import { findSection, type Section } from "./house-rules.ts";
import { unsupportedNumbers } from "./numbers.ts";
import { findPassage } from "./passages.ts";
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
  const passages = new Set<string>();
  for (const quote of quotes) {
    const text = normalizeText(quote);
    if (text.length < MIN_QUOTE_LENGTH || text.split(" ").length < MIN_QUOTE_WORDS) {
      return { ok: false, reason: `The quote is too short: "${quote}"` };
    }
    const passage = findPassage(section.text, quote);
    if (passage === null) {
      return { ok: false, reason: `The quote is not in the section "${section.name}": "${quote}"` };
    }
    passages.add(passage);
  }
  return { ok: true, passages: [...passages] };
}

type Grounding = { ok: true; passages: string[] } | { ok: false; reason: string };

// "Which two statements are true?" counts the options, not a thing in the rules.
const OPTION_COUNT_WORDS = /\b(which|choose|select|pick|name)( the)? (one|two|three|[1-3])\b/gi;

/**
 * Gate 3: each number of a correct option occurs in the quotes, and each number of the prompt
 * occurs in the section.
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
  return null;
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
