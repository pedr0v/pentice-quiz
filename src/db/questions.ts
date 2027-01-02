import { sha256 } from "../domain/hash.ts";
import type { Section } from "../domain/house-rules.ts";
import type { Option, OptionId, Question, QuestionKeys } from "../domain/question.ts";
import type { Selectable } from "../domain/selection.ts";
import { normalizeText } from "../domain/text.ts";
import type { AcceptedQuestion } from "../generation/generate.ts";
import type { BankQuestion, StrategyName } from "../generation/strategies.ts";
import { type Database, execute, queryAll } from "./database.ts";

/**
 * The app retires a question with this reason if its rule is different in a new document version.
 * Only this reason releases the keys of a question, so a person cannot use it.
 */
export const RULE_CHANGED = "rule_changed";

/**
 * SQL that is 1 if a question of an attempt does not count. A retired question is void in an open
 * attempt, also with the reason `rule_changed`: the guest reads the current house rules during the
 * quiz, and the stored answer is the old rule. The submit freezes this state: a later retirement
 * changes nothing. The query needs the aliases `a` for the attempt, `q` for the question and `ans`
 * for the answer or its absence.
 */
export const IS_VOID = `CASE a.status
  WHEN 'submitted' THEN ans.points IS NULL
  ELSE q.retired_at IS NOT NULL
END`;

/**
 * The keys that a new question cannot use. A question that a person retired keeps its keys, so
 * the generator cannot write it again.
 */
export function listQuestionKeys(db: Database, buildingId: number): QuestionKeys[] {
  return queryAll(
    db,
    `SELECT prompt_key AS promptKey, fact_key AS factKey
     FROM questions WHERE building_id = :buildingId AND retired_reason IS NOT :released`,
    { buildingId, released: RULE_CHANGED },
  );
}

export type QuestionOrigin = {
  buildingId: number;
  documentId: number;
  runId: number | null;
  source: "llm" | "seed";
  strategy: StrategyName;
  now: Date;
};

/**
 * Adds a question to the bank and links it to the document version.
 * Returns false if another question of the building holds the same prompt or fact.
 */
export function addQuestion(
  db: Database,
  { question, section }: AcceptedQuestion,
  { buildingId, documentId, runId, source, strategy, now }: QuestionOrigin,
): boolean {
  const { changes, lastInsertRowid } = execute(
    db,
    `INSERT INTO questions (building_id, section, prompt, options, correct_option_ids, quotes, risk,
       source, strategy, generation_run_id, prompt_key, fact_key, created_at)
     VALUES (:buildingId, :section, :prompt, :options, :correctOptionIds, :quotes, :risk,
       :source, :strategy, :runId, :promptKey, :factKey, :now)
     ON CONFLICT DO NOTHING`,
    {
      buildingId,
      section: question.section,
      prompt: question.prompt,
      options: JSON.stringify(question.options),
      correctOptionIds: JSON.stringify(question.correctOptionIds),
      quotes: JSON.stringify(question.quotes),
      risk: question.risk,
      source,
      strategy,
      runId,
      promptKey: question.promptKey,
      factKey: question.factKey,
      now: now.toISOString(),
    },
  );
  if (changes === 0) return false;
  linkQuestion(db, Number(lastInsertRowid), documentId, section);
  return true;
}

/** Makes a question available for the document version. */
export function linkQuestion(
  db: Database,
  questionId: number,
  documentId: number,
  section: Section,
): void {
  execute(
    db,
    `INSERT INTO document_questions (document_id, question_id, section, section_order, section_hash)
     VALUES (:documentId, :questionId, :section, :sectionOrder, :sectionHash)
     ON CONFLICT DO NOTHING`,
    {
      documentId,
      questionId,
      section: section.name,
      sectionOrder: section.order,
      sectionHash: sectionHash(section),
    },
  );
}

/**
 * A change of the layout or of the emphasis does not change the hash. The heading is a part of it,
 * because "Open 8:00 AM to 8:00 PM" is another rule below another heading.
 */
export function sectionHash({ name, text }: Section): string {
  return sha256(`${normalizeText(name)}\n${normalizeText(text)}`);
}

/** Returns false if the question is unknown or already retired. */
export function retireActiveQuestion(db: Database, now: Date, id: number, reason: string): boolean {
  const { changes } = execute(
    db,
    `UPDATE questions SET retired_at = :now, retired_reason = :reason
     WHERE id = :id AND retired_at IS NULL`,
    { id, reason, now: now.toISOString() },
  );
  return changes === 1;
}

export type UnlinkedQuestion = Pick<
  Question,
  "prompt" | "options" | "correctOptionIds" | "quotes"
> & {
  id: number;
  /** The name of its section in the newest version that has the question. */
  lastSection: string;
  /** The sections with which the question passed the gates. */
  sectionHashes: string[];
};

/** The active questions of the building that the document version does not have. */
export function listUnlinkedQuestions(db: Database, documentId: number): UnlinkedQuestion[] {
  return queryAll<QuestionContentRow & { id: number; lastSection: string; sectionHashes: string }>(
    db,
    `SELECT q.id, ${QUESTION_CONTENT_COLUMNS},
       (SELECT section FROM document_questions WHERE question_id = q.id
        ORDER BY document_id DESC LIMIT 1) AS lastSection,
       (SELECT json_group_array(DISTINCT section_hash) FROM document_questions
        WHERE question_id = q.id) AS sectionHashes
     FROM questions q
     WHERE q.building_id = (SELECT building_id FROM documents WHERE id = :documentId)
       AND q.retired_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM document_questions
                       WHERE document_id = :documentId AND question_id = q.id)
     ORDER BY q.id`,
    { documentId },
  ).map((row) => ({
    ...parseQuestionContent(row),
    sectionHashes: JSON.parse(row.sectionHashes) as string[],
  }));
}

/** The questions that a new attempt can use. */
export function listActiveQuestions(
  db: Database,
  documentId: number,
): (Omit<Selectable, "missRate"> & { factKey: string })[] {
  return queryAll(
    db,
    `SELECT q.id, dq.section_order AS sectionOrder, q.risk, q.fact_key AS factKey
     FROM document_questions dq JOIN questions q ON q.id = dq.question_id
     WHERE dq.document_id = :documentId AND q.retired_at IS NULL
     ORDER BY q.id`,
    { documentId },
  );
}

/** The active questions of the document version, for the plan of a generation. */
export function listBankQuestions(db: Database, documentId: number): BankQuestion[] {
  return queryAll<Omit<BankQuestion, "quotes"> & { quotes: string }>(
    db,
    `SELECT q.id, dq.section, q.prompt, q.quotes, q.strategy
     FROM document_questions dq JOIN questions q ON q.id = dq.question_id
     WHERE dq.document_id = :documentId AND q.retired_at IS NULL ORDER BY q.id`,
    { documentId },
  ).map((row) => ({ ...row, quotes: JSON.parse(row.quotes) as string[] }));
}

/** The content of a question with its JSON columns as text. */
export type QuestionContentRow = {
  section: string;
  prompt: string;
  options: string;
  correctOptionIds: string;
  quotes: string;
};

type ParsedContent = { options: Option[]; correctOptionIds: OptionId[]; quotes: string[] };

/**
 * The section name in the current document. A heading can change while the rule stays the same.
 * A question that is not in the current document keeps the name from its creation.
 */
export const CURRENT_SECTION = `coalesce(
  (SELECT dq.section FROM document_questions dq
   JOIN buildings b ON b.current_document_id = dq.document_id
   WHERE dq.question_id = q.id AND b.id = q.building_id),
  q.section) AS section`;

/** The SELECT list for `QuestionContentRow`. The table alias must be `q`. */
export const QUESTION_CONTENT_COLUMNS = `${CURRENT_SECTION}, q.prompt, q.options,
  q.correct_option_ids AS correctOptionIds, q.quotes`;

/** Replaces the JSON columns of a row with their values. */
export function parseQuestionContent<T extends QuestionContentRow>(
  row: T,
): Omit<T, keyof ParsedContent> & ParsedContent {
  return {
    ...row,
    options: JSON.parse(row.options),
    correctOptionIds: JSON.parse(row.correctOptionIds),
    quotes: JSON.parse(row.quotes),
  };
}
