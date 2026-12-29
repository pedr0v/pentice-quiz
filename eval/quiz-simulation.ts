import { loadConfig } from "../src/config.ts";
import { seededRandom } from "../src/domain/random.ts";
import { MIN_QUIZ_LENGTH, SELECTION_STRATEGIES } from "../src/domain/selection.ts";
import { type Evaluation, share } from "./experiment.ts";
import type { LabeledEntry } from "./review.ts";

/*
 * A guest sees a quiz and not a bank. A bank with 5% wrong questions can give many quizzes with one
 * wrong question, because a quiz has 5 to 8 questions.
 */

const QUIZZES = 10_000;
export const QUIZ_LENGTHS = [5, 6, 8] as const;

/** The strategy of the app without QUIZ_STRATEGY in its environment. */
export const DEFAULT_STRATEGY = loadConfig({}).quiz.strategy;

/**
 * The share of quizzes with one or more wrong questions, for the bank of one building. In production,
 * the ID of the attempt is the seed of the selection. Here the number of the quiz replaces the ID, so
 * two reports of the same labels have the same rate. As in production, a bank with fewer than 5
 * questions gives no quiz.
 */
export function wrongQuizRate(bank: readonly LabeledEntry[], length: number): Evaluation[] {
  if (bank.length < MIN_QUIZ_LENGTH) return [];
  // In a first attempt, nobody missed a question before.
  const pool = bank.map(({ section, question }, id) => ({
    id,
    sectionOrder: section.order,
    risk: question.risk,
    missRate: 0,
  }));
  const select = SELECTION_STRATEGIES[DEFAULT_STRATEGY];
  let wrongQuizzes = 0;
  for (let quiz = 0; quiz < QUIZZES; quiz++) {
    const selected = select(pool, length, seededRandom(`simulated attempt ${quiz}`));
    if (selected.some(({ id }) => bank[id]!.label === "wrong")) wrongQuizzes++;
  }
  return share("wrong_quiz_rate", wrongQuizzes, QUIZZES);
}
