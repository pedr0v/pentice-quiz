import { z } from "zod";
import { type Candidate, candidateSchema } from "./candidate.ts";
import { findSection, type Section } from "./house-rules.ts";
import { unsupportedNumbers } from "./numbers.ts";
import type { QuestionKeys } from "./question.ts";
import { normalizeText } from "./text.ts";

/** The gates in the order in which a question passes them. */
export const GATES = ["schema", "grounding", "numbers", "duplicate", "verifier"] as const;
export type Gate = (typeof GATES)[number];

export type GateFailure = { ok: false; gate: Gate; reason: string };
export type GatePass = { ok: true; candidate: Candidate; section: Section };

// A shorter quote, such as "10:00 PM", occurs in many rules and proves nothing.
const MIN_QUOTE_LENGTH = 12;

/** Gates 1 to 3. They need no LLM, so the same input always gives the same result. */
export function runDeterministicGates(
  raw: unknown,
  sections: readonly Section[],
): GatePass | GateFailure {
  const parsed = candidateSchema.safeParse(raw);
  if (!parsed.success) return fail("schema", z.prettifyError(parsed.error));
  const candidate = parsed.data;

  const section = findSection(sections, candidate.section);
  if (!section) return fail("schema", `Unknown section: ${candidate.section}`);

  const groundingError = checkGrounding(candidate, section);
  if (groundingError) return fail("grounding", groundingError);

  const numbersError = checkNumbers(candidate);
  if (numbersError) return fail("numbers", numbersError);

  return { ok: true, candidate, section };
}

/** Gate 2: each quote is a verbatim part of the named section. */
export function checkGrounding(
  { quotes }: Pick<Candidate, "quotes">,
  section: Section,
): string | null {
  const sectionText = normalizeText(section.text);
  for (const quote of quotes) {
    const text = normalizeText(quote);
    if (text.length < MIN_QUOTE_LENGTH) return `The quote is too short: "${quote}"`;
    if (!sectionText.includes(text)) {
      return `The quote is not in the section "${section.name}": "${quote}"`;
    }
  }
  return null;
}

/** Gate 3: each number of a correct option occurs in the quotes. */
export function checkNumbers({
  options,
  correct,
  quotes,
}: Pick<Candidate, "options" | "correct" | "quotes">): string | null {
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
