import { type Database, queryAll } from "../db/database.ts";
import { CURRENT_SECTION } from "../db/questions.ts";

// A question that most guests miss can be unclear or wrong. A person must read it.
const REVIEW_MISS_RATE = 0.8;
const REVIEW_MIN_ANSWERS = 5;

type Counts = { asked: number; wrong: number; partial: number };

type Options = { firstAttemptsOnly: boolean; minAnswers: number };

/** A miss is each outcome other than `correct`. */
const missRate = ({ asked, wrong, partial }: Counts) => (wrong + partial) / asked;

/** The questions of a building with their texts, the most missed first. */
export function listMissedQuestions(db: Database, buildingId: number, options: Options) {
  const texts = queryAll<{ id: number; prompt: string; quotes: string }>(
    db,
    "SELECT id, prompt, quotes FROM questions WHERE building_id = :buildingId AND retired_at IS NULL",
    { buildingId },
  );
  const textOf = new Map(texts.map(({ id, prompt, quotes }) => [id, { prompt, quotes }]));
  const { questions, sections } = listMissRates(db, buildingId, options);
  return {
    firstAttemptsOnly: options.firstAttemptsOnly,
    questions: questions.map((question) => {
      const { prompt, quotes } = textOf.get(question.questionId)!;
      return {
        ...question,
        prompt,
        quotes: JSON.parse(quotes) as string[],
        needsReview: question.missRate >= REVIEW_MISS_RATE && question.asked >= REVIEW_MIN_ANSWERS,
      };
    }),
    sections,
  };
}

/**
 * The miss rates of the questions and of the sections, the most missed first. Only submitted
 * attempts count. A guest waits for this result, so it reads no quote: the text of a rule can be
 * long, and each answer refers to it.
 * One miss of one guest is a rate of 100% and proves little, so the items with fewer answers
 * than `minAnswers` come last.
 * A retake is biased, because the guest already saw the correct answers.
 */
export function listMissRates(
  db: Database,
  buildingId: number,
  { firstAttemptsOnly, minAnswers }: Options,
) {
  const rows = queryAll<Counts & { questionId: number; section: string }>(
    db,
    `SELECT q.id AS questionId, ${CURRENT_SECTION}, counts.asked, counts.wrong, counts.partial
     FROM (
       SELECT question_id, count(*) AS asked,
         count(*) FILTER (WHERE outcome = 'wrong') AS wrong,
         count(*) FILTER (WHERE outcome = 'partial') AS partial
       FROM answer_facts
       WHERE building_id = :buildingId AND (is_first_submitted = 1 OR :allAttempts = 1)
       GROUP BY question_id
     ) counts JOIN questions q ON q.id = counts.question_id
     WHERE q.retired_at IS NULL
     ORDER BY q.id`,
    { buildingId, allAttempts: firstAttemptsOnly ? 0 : 1 },
  );

  const sections = new Map<string, Counts>();
  for (const { section, asked, wrong, partial } of rows) {
    const total = sections.get(section) ?? { asked: 0, wrong: 0, partial: 0 };
    sections.set(section, {
      asked: total.asked + asked,
      wrong: total.wrong + wrong,
      partial: total.partial + partial,
    });
  }

  return {
    questions: rows
      .map((row) => ({
        ...row,
        missRate: missRate(row),
        fewAnswers: row.asked < minAnswers,
      }))
      .toSorted(byMissRate),
    sections: [...sections]
      .map(([section, counts]) => ({
        section,
        ...counts,
        missRate: missRate(counts),
        fewAnswers: counts.asked < minAnswers,
      }))
      .toSorted(byMissRate),
  };
}

type Ranked = { missRate: number; asked: number; fewAnswers: boolean };

/** With the same miss rate, the item with more answers comes first. */
function byMissRate(a: Ranked, b: Ranked) {
  return (
    Number(a.fewAnswers) - Number(b.fewAnswers) || b.missRate - a.missRate || b.asked - a.asked
  );
}
