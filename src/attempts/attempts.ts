import { randomUUID } from "node:crypto";
import { getBuilding, getDocument } from "../db/buildings.ts";
import { type Database, execute, inTransaction, queryAll, queryOne } from "../db/database.ts";
import {
  IS_VOID,
  listActiveQuestions,
  parseQuestionContent,
  QUESTION_CONTENT_COLUMNS,
  type QuestionContentRow,
} from "../db/questions.ts";
import { parseHouseRules } from "../domain/house-rules.ts";
import type { OptionId } from "../domain/question.ts";
import { seededRandom } from "../domain/random.ts";
import {
  finalScore,
  isPassed,
  type Outcome,
  POINTS_MAX,
  scoreAnswer,
  toPercentage,
  WEIGHT_GROWTH,
  weightAt,
} from "../domain/scoring.ts";
import { MIN_QUIZ_LENGTH, type Selectable, SELECTION_STRATEGIES } from "../domain/selection.ts";
import { AppError } from "../errors.ts";
import { requestMoreQuestions } from "../generation/run.ts";
import type { StrategyName } from "../generation/strategies.ts";
import type { Invite } from "../invites/invites.ts";
import { listMissRates } from "../operations/missed-questions.ts";

export type QuizRules = {
  passThreshold: number;
  maxAttempts: number;
  /** The strategy of an attempt whose request names none, as on the guest page. */
  strategy: StrategyName;
  quizLength: number;
  attemptTtlHours: number;
  /** A rule with fewer answers is not "often missed". */
  missedMinAnswers: number;
};

type Booking = Pick<Invite, "buildingId" | "guestRef">;

/** `void` means that operations removed each question. Such an attempt has no score, as an expired one. */
export type AttemptStatus = "in_progress" | "submitted" | "expired" | "void";

type AttemptSummary = { id: string; attemptNumber: number; status: AttemptStatus };

type AttemptRow = AttemptSummary & {
  buildingName: string;
  pointsMax: number;
  passThreshold: number;
  finalScore: number | null;
  passed: 0 | 1 | null;
  startedAt: string;
  expiresAt: string;
  submittedAt: string | null;
};

type AttemptQuestionRow = QuestionContentRow & {
  position: number;
  weight: number;
  selectedOptionIds: string | null;
  points: number | null;
  outcome: Outcome | "void" | null;
  isVoid: 0 | 1;
};

const HOUR_MS = 60 * 60 * 1000;
const OFTEN_MISSED_TOPICS = 3;
const NOT_READY_RETRY_SECONDS = 30;
const RETAKE_RETRY_SECONDS = 5 * 60;

// ---------------------------------------------------------------------------
// Expire
// ---------------------------------------------------------------------------

/**
 * Closes the attempts after their expiry. They get no score and do not use an attempt.
 * The recurring job calls it for all bookings. Each access calls it for one booking, so the
 * guest never sees the state between two runs of the job.
 */
export function expireAttempts(db: Database, now: Date, booking?: Booking): void {
  execute(
    db,
    `UPDATE attempts SET status = 'expired'
     WHERE status = 'in_progress' AND expires_at <= :now
       AND (:buildingId IS NULL OR (building_id = :buildingId AND guest_ref = :guestRef))`,
    {
      now: now.toISOString(),
      buildingId: booking?.buildingId ?? null,
      guestRef: booking?.guestRef ?? null,
    },
  );
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Returns the attempt in progress, or starts a new one.
 * These values freeze here: the question set, the order, the weights, the threshold and the maximum
 * points. The formula is code, so a new deployment of it also applies to the open attempts.
 */
export function createAttempt(
  db: Database,
  rules: QuizRules,
  now: Date,
  invite: Invite,
  { retake, strategy = rules.strategy }: { retake: boolean; strategy?: StrategyName },
): { attemptId: string; created: boolean } {
  const attempt = inTransaction(db, () => {
    const attempts = listAttempts(db, now, invite);
    const inProgress = attempts.find(({ status }) => status === "in_progress");
    if (inProgress) return { attemptId: inProgress.id, created: false };

    const submitted = attempts.filter(({ status }) => status === "submitted");
    const details = { attemptId: submitted[0]?.id };
    if (submitted.length > 0 && !retake) {
      throw new AppError(409, "already_submitted", "You already submitted this quiz.", { details });
    }
    if (submitted.length >= rules.maxAttempts) {
      const message = `You used all ${rules.maxAttempts} attempts.`;
      throw new AppError(409, "attempt_limit_reached", message, { details });
    }

    const eligible = listEligibleQuestions(db, rules, invite);
    if (eligible.length < MIN_QUIZ_LENGTH) {
      if (submitted.length > 0) return null;
      throw new AppError(503, "quiz_not_ready", "The quiz of this building is not ready yet.", {
        retryAfterSeconds: NOT_READY_RETRY_SECONDS,
      });
    }

    const attemptId = randomUUID();
    const questions = SELECTION_STRATEGIES[strategy](
      eligible,
      rules.quizLength,
      seededRandom(attemptId),
    );
    execute(
      db,
      `INSERT INTO attempts (id, building_id, document_id, invite_id, guest_ref, attempt_number,
         strategy, question_count, status, points_max, pass_threshold, weight_growth, started_at, expires_at)
       VALUES (:attemptId, :buildingId, :documentId, :inviteId, :guestRef, :attemptNumber,
         :strategy, :questionCount, 'in_progress', :pointsMax, :passThreshold, :weightGrowth, :startedAt,
         :expiresAt)`,
      {
        attemptId,
        buildingId: invite.buildingId,
        documentId: getBuilding(db, invite.buildingId).currentDocumentId,
        inviteId: invite.id,
        guestRef: invite.guestRef,
        attemptNumber: (attempts[0]?.attemptNumber ?? 0) + 1,
        strategy,
        questionCount: questions.length,
        pointsMax: POINTS_MAX,
        passThreshold: rules.passThreshold,
        weightGrowth: WEIGHT_GROWTH,
        startedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + rules.attemptTtlHours * HOUR_MS).toISOString(),
      },
    );
    questions.forEach(({ id: questionId }, position) =>
      execute(
        db,
        `INSERT INTO attempt_questions (attempt_id, position, question_id, weight)
         VALUES (:attemptId, :position, :questionId, :weight)`,
        { attemptId, position, questionId, weight: weightAt(position) },
      ),
    );
    return { attemptId, created: true };
  });
  if (attempt) return attempt;

  // An error inside the transaction would also remove the new job.
  const { currentDocumentId } = getBuilding(db, invite.buildingId);
  requestMoreQuestions(db, now, currentDocumentId, rules.quizLength);
  // The job can fail, and without an API key it adds nothing. So no message promises a new quiz.
  const isBankSmall = listActiveQuestions(db, currentDocumentId).length < MIN_QUIZ_LENGTH;
  const [code, message] = isBankSmall
    ? ["bank_too_small", "This building does not have enough questions for another quiz now."]
    : [
        "retake_not_ready",
        "Without the questions that you answered right, there are not enough for another quiz now.",
      ];
  throw new AppError(503, code, message, { retryAfterSeconds: RETAKE_RETRY_SECONDS });
}

/**
 * The questions that this guest can get. A guest never gets a question about a fact that they
 * answered fully right, also if its text is different. A question with a mistake can return.
 */
function listEligibleQuestions(
  db: Database,
  { missedMinAnswers }: QuizRules,
  { buildingId, guestRef }: Booking,
): Selectable[] {
  const known = queryAll<{ factKey: string }>(
    db,
    `SELECT DISTINCT q.fact_key AS factKey
     FROM answer_facts f JOIN questions q ON q.id = f.question_id
     WHERE f.building_id = :buildingId AND f.guest_ref = :guestRef AND f.outcome = 'correct'`,
    { buildingId, guestRef },
  );
  const knownFacts = new Set(known.map(({ factKey }) => factKey));
  const { questions } = listMissRates(db, buildingId, {
    firstAttemptsOnly: true,
    minAnswers: missedMinAnswers,
  });
  const missRates = new Map(
    questions
      .filter(({ fewAnswers }) => !fewAnswers)
      .map(({ questionId, missRate }) => [questionId, missRate]),
  );
  return listActiveQuestions(db, getBuilding(db, buildingId).currentDocumentId)
    .filter(({ factKey }) => !knownFacts.has(factKey))
    .map((question) => ({ ...question, missRate: missRates.get(question.id) ?? 0 }));
}

/** All attempts of the booking, newest first. Two invites of one booking share them. */
function listAttempts(db: Database, now: Date, booking: Booking): AttemptSummary[] {
  expireAttempts(db, now, booking);
  const { buildingId, guestRef } = booking;
  return queryAll(
    db,
    `SELECT id, attempt_number AS attemptNumber, status FROM attempts
     WHERE building_id = :buildingId AND guest_ref = :guestRef ORDER BY attempt_number DESC`,
    { buildingId, guestRef },
  );
}

// ---------------------------------------------------------------------------
// Answer and submit
// ---------------------------------------------------------------------------

/** Saves or replaces one answer. */
export function saveAnswer(
  db: Database,
  now: Date,
  invite: Invite,
  attemptId: string,
  { position, optionIds }: { position: number; optionIds: readonly OptionId[] },
): void {
  const attempt = getAttempt(db, now, invite, attemptId);
  if (attempt.status !== "in_progress") throw closedError(attempt);

  const question = listAttemptQuestions(db, attemptId)[position];
  if (!question) {
    throw new AppError(404, "unknown_position", `The quiz has no question at ${position}.`);
  }
  if (question.correctOptionIds.length === 1 && optionIds.length > 1) {
    throw new AppError(422, "single_answer_only", "This question accepts exactly one option.");
  }
  execute(
    db,
    `INSERT INTO answers (attempt_id, position, selected_option_ids, answered_at)
     VALUES (:attemptId, :position, :selected, :answeredAt)
     ON CONFLICT (attempt_id, position) DO UPDATE
     SET selected_option_ids = excluded.selected_option_ids, answered_at = excluded.answered_at`,
    {
      attemptId,
      position,
      selected: JSON.stringify(optionIds.toSorted()),
      answeredAt: now.toISOString(),
    },
  );
}

/**
 * Scores the attempt and closes it. A second submit changes nothing. A void question has no
 * points and no weight. An attempt with only void questions has no score, so it becomes void too.
 */
export function submitAttempt(db: Database, now: Date, invite: Invite, attemptId: string): void {
  const hasScore = inTransaction(db, () => {
    const attempt = getAttempt(db, now, invite, attemptId);
    if (attempt.status === "submitted") return true;
    // The first response can get lost, so a second submit gives the same error.
    if (attempt.status === "void") return false;
    if (attempt.status !== "in_progress") throw closedError(attempt);

    const questions = listAttemptQuestions(db, attemptId);
    const counted = questions.filter(({ isVoid }) => !isVoid);
    if (counted.length === 0) {
      execute(db, "UPDATE attempts SET status = 'void' WHERE id = :attemptId", { attemptId });
      return false;
    }
    const missingPositions = counted
      .filter(({ selectedOptionIds }) => selectedOptionIds === null)
      .map(({ position }) => position);
    if (missingPositions.length > 0) {
      throw new AppError(422, "missing_answers", "Some questions have no answer.", {
        details: { missingPositions },
      });
    }

    const { pointsMax, passThreshold } = attempt;
    const scored = counted.map(({ position, weight, correctOptionIds, selectedOptionIds }) => ({
      position,
      weight,
      ...scoreAnswer(correctOptionIds, selectedOptionIds!, pointsMax),
    }));
    const voided = questions
      .filter(({ isVoid }) => isVoid)
      .map(({ position }) => ({ position, points: null, outcome: "void" }));
    // The triggers block changes to a closed attempt, so the answers come before the status.
    // A void question without an answer has no row, and it stays so.
    for (const { position, points, outcome } of [...scored, ...voided]) {
      execute(
        db,
        `UPDATE answers SET points = :points, outcome = :outcome
         WHERE attempt_id = :attemptId AND position = :position`,
        { attemptId, position, points, outcome },
      );
    }
    const score = finalScore(scored);
    execute(
      db,
      `UPDATE attempts SET status = 'submitted', final_score = :score, passed = :passed,
         submitted_at = :submittedAt WHERE id = :attemptId`,
      {
        attemptId,
        score,
        passed: isPassed(score, passThreshold, pointsMax) ? 1 : 0,
        submittedAt: now.toISOString(),
      },
    );
    return true;
  });
  if (hasScore) return;
  // An error inside the transaction would also undo the new status.
  const message =
    "Operations removed each question of this quiz, so it has no score. Start a new quiz. " +
    "This quiz does not count as an attempt.";
  throw new AppError(409, "attempt_void", message);
}

function closedError({ status }: AttemptSummary): AppError {
  return new AppError(409, "attempt_closed", `The attempt is ${status}. It cannot change.`);
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/** What the guest sees on the start screen of the invite link. */
export function viewInvite(db: Database, rules: QuizRules, now: Date, invite: Invite) {
  const attempts = listAttempts(db, now, invite).filter(
    ({ status }) => status === "in_progress" || status === "submitted",
  );
  const submitted = attempts.filter(({ status }) => status === "submitted");
  const current = attempts[0];
  const eligible = listEligibleQuestions(db, rules, invite).length;
  const { sections } = listMissRates(db, invite.buildingId, {
    firstAttemptsOnly: true,
    minAnswers: rules.missedMinAnswers,
  });
  return {
    building: { name: getBuilding(db, invite.buildingId).name },
    guestRef: invite.guestRef,
    // An open quiz keeps its length. A small bank can give a new quiz with fewer questions.
    quizLength:
      current?.status === "in_progress"
        ? listAttemptQuestions(db, current.id).length
        : Math.min(rules.quizLength, eligible),
    /** False if a new quiz is not possible now, because the bank is too small. */
    ready: eligible >= MIN_QUIZ_LENGTH,
    /** The topics that other guests miss most. The start screen names them. */
    oftenMissed: sections
      .filter(({ missRate, fewAnswers }) => missRate > 0 && !fewAnswers)
      .slice(0, OFTEN_MISSED_TOPICS)
      .map(({ section }) => section),
    currentAttempt: current ? { id: current.id, status: current.status } : null,
    attemptsRemaining: Math.max(0, rules.maxAttempts - submitted.length),
  };
}

/**
 * The current house rules of the building, as the guest reads them. The view has no question and
 * no guest data.
 */
export function viewHouseRules(db: Database, { buildingId }: Invite) {
  const { currentDocumentId } = getBuilding(db, buildingId);
  // The registration accepts only a document with a heading and a text.
  const { title, intro, sections } = parseHouseRules(getDocument(db, currentDocumentId).markdown)!;
  return { title, intro, sections: sections.map(({ name, text }) => ({ name, text })) };
}

/**
 * The attempt as the guest sees it. Before submit, it must not contain the correct options,
 * the quotes, the risk or the weights. The section is only the topic of the question.
 */
export function viewAttempt(db: Database, now: Date, invite: Invite, attemptId: string) {
  const attempt = getAttempt(db, now, invite, attemptId);
  const questions = listAttemptQuestions(db, attemptId);
  const view = {
    id: attempt.id,
    building: { name: attempt.buildingName },
    attemptNumber: attempt.attemptNumber,
    status: attempt.status,
    startedAt: attempt.startedAt,
    expiresAt: attempt.expiresAt,
    questions: questions.map((question) => ({
      position: question.position,
      section: question.section,
      prompt: question.prompt,
      options: question.options,
      multiple: question.correctOptionIds.length > 1,
      selectedOptionIds: question.selectedOptionIds,
      /** The question does not count, and it needs no answer. */
      isVoid: question.isVoid,
    })),
  };
  if (attempt.status !== "submitted") return view;

  return {
    ...view,
    result: {
      finalScore: attempt.finalScore!,
      maxScore: attempt.pointsMax,
      percentage: toPercentage(attempt.finalScore!, attempt.pointsMax),
      passed: attempt.passed === 1,
      passThreshold: attempt.passThreshold,
      submittedAt: attempt.submittedAt!,
      // The stored answer of a void question can be wrong, so the guest must not see it.
      questions: questions
        .filter(({ isVoid }) => !isVoid)
        .map((question) => ({
          position: question.position,
          selectedOptionIds: question.selectedOptionIds!,
          correctOptionIds: question.correctOptionIds,
          points: question.points!,
          outcome: question.outcome as Outcome,
          weight: question.weight,
          quotes: question.quotes,
        })),
    },
  };
}

/** An attempt of another booking gives the same error as an unknown attempt. */
function getAttempt(db: Database, now: Date, booking: Booking, id: string): AttemptRow {
  expireAttempts(db, now, booking);
  const { buildingId, guestRef } = booking;
  const attempt = queryOne<AttemptRow>(
    db,
    `SELECT a.id, b.name AS buildingName, a.attempt_number AS attemptNumber, a.status,
       a.points_max AS pointsMax, a.pass_threshold AS passThreshold,
       a.final_score AS finalScore, a.passed, a.started_at AS startedAt,
       a.expires_at AS expiresAt, a.submitted_at AS submittedAt
     FROM attempts a JOIN buildings b ON b.id = a.building_id
     WHERE a.id = :id AND a.building_id = :buildingId AND a.guest_ref = :guestRef`,
    { id, buildingId, guestRef },
  );
  if (!attempt) throw new AppError(404, "unknown_attempt", "This attempt does not exist.");
  return attempt;
}

/** The questions in quiz order, so the index in the list is the position. */
function listAttemptQuestions(db: Database, attemptId: string) {
  return queryAll<AttemptQuestionRow>(
    db,
    `SELECT aq.position, aq.weight, ${QUESTION_CONTENT_COLUMNS},
       ans.selected_option_ids AS selectedOptionIds, ans.points, ans.outcome,
       ${IS_VOID} AS isVoid
     FROM attempt_questions aq
     JOIN attempts a ON a.id = aq.attempt_id
     JOIN questions q ON q.id = aq.question_id
     LEFT JOIN answers ans ON ans.attempt_id = aq.attempt_id AND ans.position = aq.position
     WHERE aq.attempt_id = :attemptId ORDER BY aq.position`,
    { attemptId },
  ).map((row) => ({
    ...parseQuestionContent(row),
    isVoid: row.isVoid === 1,
    selectedOptionIds:
      row.selectedOptionIds === null ? null : (JSON.parse(row.selectedOptionIds) as OptionId[]),
  }));
}
