import { type Database, queryAll } from "../db/database.ts";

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
 * A retake is biased, because the guest already saw the correct answers.
 */
export function listMissedQuestions(
  db: Database,
  buildingId: number,
  { firstAttemptsOnly }: { firstAttemptsOnly: boolean },
) {
  const rows = queryAll<MissedQuestionRow>(
    db,
    `SELECT q.id AS questionId, q.section, q.prompt, q.quotes,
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
        needsReview: missRate(row) >= REVIEW_MISS_RATE && row.asked >= REVIEW_MIN_ANSWERS,
      }))
      .toSorted(byMissRate),
    sections: [...sections]
      .map(([section, counts]) => ({ section, ...counts, missRate: missRate(counts) }))
      .toSorted(byMissRate),
  };
}

/** With the same miss rate, the item with more answers comes first. */
function byMissRate(
  a: { missRate: number; asked: number },
  b: { missRate: number; asked: number },
) {
  return b.missRate - a.missRate || b.asked - a.asked;
}
