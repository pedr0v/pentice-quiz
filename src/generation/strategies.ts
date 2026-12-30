import type { HouseRules } from "../domain/house-rules.ts";
import { passageText, splitPassages } from "../domain/passages.ts";
import { passageRisks } from "../domain/risk.ts";
import { normalizeText } from "../domain/text.ts";

export const STRATEGY_NAMES = ["by_section", "by_risk", "by_past_mistakes"] as const;
export type StrategyName = (typeof STRATEGY_NAMES)[number];

/** A part of the house rules that the generator receives. */
export type Passage = {
  section: string;
  text: string;
  /** The prompts of the questions that the bank already has about this text. */
  avoid: string[];
};

/** The content of one generation call. */
export type GenerationBatch = { passages: Passage[]; questionsPerPassage: number };

/** An active question of the document. */
export type BankQuestion = {
  id: number;
  section: string;
  prompt: string;
  quotes: string[];
  strategy: StrategyName;
};

export type GenerationContext = {
  rules: HouseRules;
  bank: readonly BankQuestion[];
  /** The questions that guests answered wrong, the most missed first. */
  missed: readonly BankQuestion[];
  /** A higher target than the default of `by_section`, for a guest who needs new questions. */
  questionsPerSection?: number | undefined;
  /** The tries of `by_section` until now, by section. */
  tries?: ReadonlyMap<string, SectionTries>;
};

/** An LLM failure or a limit of the run stops a try before a verdict on each question. */
export type SectionTries = { complete: number; stopped: number };

/**
 * A strategy decides which content the generator receives. The plan has only the missing work,
 * so a second run after an error or a stop does not repeat a call.
 */
export type GenerationStrategy = (context: GenerationContext) => GenerationBatch[];

const PASSAGES_PER_CALL = 4;
const QUESTIONS_PER_PASSAGE = 2;
// A document with few sections still needs enough questions for a quiz and a retake.
const MIN_CANDIDATES = 12;
const MAX_TARGETS = 8;

/**
 * Coverage: each section gets the same number of questions. A section gets its second complete try
 * only after each other section had one. The sections with stopped tries come last and in their own
 * batches: they can use all calls of a run again, or stop the call of a good section.
 */
const bySection: GenerationStrategy = ({
  rules: { sections },
  bank,
  questionsPerSection = 0,
  tries = new Map(),
}) => {
  const questionsPerPassage = Math.max(
    QUESTIONS_PER_PASSAGE,
    questionsPerSection,
    Math.ceil(MIN_CANDIDATES / sections.length),
  );
  const passages = sections
    .map(({ name, text }) => ({
      section: name,
      text,
      avoid: bank.filter(({ section }) => section === name).map(({ prompt }) => prompt),
    }))
    .filter(({ avoid }) => avoid.length < questionsPerPassage);
  const triesOf = ({ section }: Passage) => tries.get(section) ?? { complete: 0, stopped: 0 };
  const fewest = Math.min(...passages.map((passage) => triesOf(passage).complete));
  const next = passages.filter((passage) => triesOf(passage).complete === fewest);
  return [...Map.groupBy(next, (passage) => triesOf(passage).stopped)]
    .toSorted(([a], [b]) => a - b)
    .flatMap(([, group]) => toBatches(group, questionsPerPassage));
};

/** Consequences: the generator receives only the sentences with the highest risk score. */
const byRisk: GenerationStrategy = ({ rules: { sections }, bank }) => {
  const riskiest = sections
    .flatMap(({ name, text }) => {
      const passages = splitPassages(text);
      const risks = passageRisks(passages);
      return passages.map((passage, index) => ({ section: name, passage, risk: risks[index]! }));
    })
    .filter(({ risk }) => risk > 0)
    .toSorted((a, b) => b.risk - a.risk)
    .slice(0, MAX_TARGETS)
    .map(({ section, passage }) => ({ section, text: passageText(passage) }));
  return planTargets("by_risk", riskiest, bank);
};

/** Past mistakes: the generator receives the rules that guests missed, for another angle. */
const byPastMistakes: GenerationStrategy = ({ bank, missed }) =>
  planTargets(
    "by_past_mistakes",
    missed
      .slice(0, MAX_TARGETS)
      .map(({ section, quotes }) => ({ section, text: quotes.join(" ") })),
    bank,
  );

export const GENERATION_STRATEGIES: Record<StrategyName, GenerationStrategy> = {
  by_section: bySection,
  by_risk: byRisk,
  by_past_mistakes: byPastMistakes,
};

/** Omits each target that already has a question of the same strategy. */
function planTargets(
  strategy: StrategyName,
  targets: readonly { section: string; text: string }[],
  bank: readonly BankQuestion[],
): GenerationBatch[] {
  const passages = new Map<string, Passage>();
  for (const { section, text } of targets) {
    const related = bank.filter(
      (question) => question.section === section && isAbout(question, text),
    );
    if (related.some((question) => question.strategy === strategy)) continue;
    passages.set(text, { section, text, avoid: related.map(({ prompt }) => prompt) });
  }
  return toBatches([...passages.values()], QUESTIONS_PER_PASSAGE);
}

/** The quotes of a question are complete sentences, so a shared sentence is a shared rule. */
function isAbout({ quotes }: BankQuestion, text: string): boolean {
  const target = normalizeText(text);
  return quotes
    .map(normalizeText)
    .some((quote) => quote.includes(target) || target.includes(quote));
}

function toBatches(passages: readonly Passage[], questionsPerPassage: number): GenerationBatch[] {
  const batches: GenerationBatch[] = [];
  for (let start = 0; start < passages.length; start += PASSAGES_PER_CALL) {
    batches.push({
      passages: passages.slice(start, start + PASSAGES_PER_CALL),
      questionsPerPassage,
    });
  }
  return batches;
}
