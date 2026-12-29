import { type Database, queryAll } from "../db/database.ts";
import { CURRENT_SECTION } from "../db/questions.ts";

// A question that most guests miss can be unclear or wrong. A person must read it.
const REVIEW_MISS_RATE = 0.8;
const REVIEW_MIN_ANSWERS = 5;

type Counts = { asked: number; wrong: number; partial: number };

type MissedQuestionRow = Counts & {
  questionId: number;
  section: string;
  prompt: string;
  quotes: string;
};

/** A miss is each outcome other than `correct`. */
const missRate = ({ asked, wrong, partial }: Counts) => (wrong + partial) / asked;

/**
 * The questions of a building, the most missed first. Only submitted attempts count.
 * One miss of one guest is a rate of 100% and proves little, so the items with fewer answers
 * than `minAnswers` come last.
 * A retake is biased, because the guest already saw the correct answers.
 */
export function listMissedQuestions(
  db: Database,
  buildingId: number,
  { firstAttemptsOnly, minAnswers }: { firstAttemptsOnly: boolean; minAnswers: number },
) {
  const rows = queryAll<MissedQuestionRow>(
    db,
    `SELECT q.id AS questionId, ${CURRENT_SECTION}, q.prompt, q.quotes,
       count(*) AS asked,
       count(*) FILTER (WHERE f.outcome = 'wrong') AS wrong,
       count(*) FILTER (WHERE f.outcome = 'partial') AS partial
     FROM answer_facts f JOIN questions q ON q.id = f.question_id
     WHERE f.building_id = :buildingId AND q.retired_at IS NULL
       AND (f.is_first_submitted = 1 OR :allAttempts = 1)
     GROUP BY q.id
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
    firstAttemptsOnly,
    questions: rows
      .map((row) => ({
        ...row,
        quotes: JSON.parse(row.quotes) as string[],
        missRate: missRate(row),
        fewAnswers: row.asked < minAnswers,
        needsReview: missRate(row) >= REVIEW_MISS_RATE && row.asked >= REVIEW_MIN_ANSWERS,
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
