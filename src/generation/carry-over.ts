import { setImmediate as nextTurn } from "node:timers/promises";
import { startActiveObservation } from "@langfuse/tracing";
import {
  type Building,
  getBuilding,
  getDocument,
  isCurrentDocument,
  type StoredDocument,
} from "../db/buildings.ts";
import { type Database, inTransaction } from "../db/database.ts";
import {
  linkQuestion,
  listActiveQuestions,
  listUnlinkedQuestions,
  retireActiveQuestion,
  RULE_CHANGED,
  sectionHash,
  type UnlinkedQuestion,
} from "../db/questions.ts";
import {
  areSameRules,
  checkNumbers,
  findQuotedSection,
  groundQuotes,
  prepareSection,
} from "../domain/gates.ts";
import { findSection, parseHouseRules, type Section } from "../domain/house-rules.ts";
import { MIN_QUIZ_LENGTH } from "../domain/selection.ts";
import type { Dependencies } from "../dependencies.ts";
import {
  enqueue,
  hasFailedCalls,
  hasFailedJob,
  type JobPayloads,
  NoApiKeyError,
} from "../jobs/queue.ts";
import type { Llm } from "./generate.ts";
import { callLimitMessage, cooldownStart, ensureQuestionBank } from "./run.ts";
import { type Verdict, verifyQuestion } from "./verify.ts";

/**
 * Gives the current document its question bank. The app calls it after each download.
 * Questions on an unchanged section stay available immediately. A job checks the others.
 */
export function prepareQuestionBank(
  deps: Dependencies,
  building: Building,
  { skipsCooldown = false } = {},
): void {
  const { db, llm, now } = deps;
  const documentId = building.currentDocumentId;
  linkUnchangedQuestions(db, documentId);
  if (listUnlinkedQuestions(db, documentId).length === 0) {
    ensureQuestionBank(deps, documentId, { skipsCooldown });
    return;
  }
  const job = { kind: "carry_over_questions", dedupeKey: `document:${documentId}` } as const;
  // Without an API key, a second job gives the same result as the first one.
  if (llm === null && hasFailedJob(db, job)) return;
  const bankSize = listActiveQuestions(db, documentId).length;
  const waitStart = cooldownStart(deps, documentId, bankSize);
  if (!skipsCooldown && hasFailedCalls(db, job, waitStart)) return;
  enqueue(db, now(), { ...job, payload: { documentId, skipsCooldown } });
}

/**
 * Queues the missing questions now if the building has too few for a quiz. A guest waits for
 * them, and the next refresh of the document can be one hour later.
 */
export function repairQuestionBank(deps: Dependencies, buildingId: number): void {
  const building = getBuilding(deps.db, buildingId);
  const { length } = listActiveQuestions(deps.db, building.currentDocumentId);
  if (length < MIN_QUIZ_LENGTH) prepareQuestionBank(deps, building);
}

/**
 * The carry-over job. It checks each active question of the building that has no link to this
 * document version. A question keeps its ID and its statistics if its answer is still correct.
 * It throws if the verifier gave no clear answer for a question, so the queue tries again later.
 */
export async function carryOverQuestions(
  deps: Dependencies,
  { documentId, skipsCooldown }: JobPayloads["carry_over_questions"],
): Promise<void> {
  const { db, llm, log } = deps;
  const document = getDocument(db, documentId);
  // A newer version has its own job.
  if (!isCurrentDocument(db, document)) return;

  const result = await startActiveObservation("carry_over_questions", async (trace) => {
    const checked = await checkUnlinkedQuestions(deps, document);
    trace.update({
      metadata: {
        building: getBuilding(db, document.buildingId).slug,
        documentHash: document.contentHash,
      },
      output: checked,
    });
    return checked;
  });
  if (result === null) return;
  const { lastReason, ...counts } = result;
  log({ event: "carry_over_finished", documentId, ...counts });

  // The generation does not wait for a question without a verdict. The guests need a quiz.
  ensureQuestionBank(deps, documentId, { skipsCooldown });
  if (counts.unchecked === 0) return;
  const message = `Questions without a verdict: ${counts.unchecked}. ${lastReason}`;
  throw llm === null ? new NoApiKeyError(message) : new Error(message);
}

/** Returns null if the document changed again. The newer version has its own job. */
async function checkUnlinkedQuestions(
  { db, llm, now, config }: Dependencies,
  document: StoredDocument,
) {
  linkUnchangedQuestions(db, document.id);
  const sections = parseHouseRules(document.markdown)!.sections.map(prepareSection);
  const result = { linked: 0, retired: 0, unchecked: 0, lastReason: "" };

  const questions = listUnlinkedQuestions(db, document.id);
  let calls = 0;
  for (const [index, question] of questions.entries()) {
    // A check without an LLM call never waits, so many of them would block each HTTP request.
    await nextTurn();
    if (calls >= config.maxLlmCallsPerRun) {
      result.unchecked += questions.length - index;
      result.lastReason = callLimitMessage(config);
      break;
    }
    // A renamed section still contains the quotes. The verifier decides if the rule is the same.
    const section =
      findSection(sections, question.lastSection) ?? findQuotedSection(question.quotes, sections);
    const verdict = await checkQuestion(llm, question, section);
    const { status, reason, isRateLimited } = verdict;
    calls += verdict.calls?.length ?? 0;
    const isStored = inTransaction(db, () => {
      // The document can change again during the LLM call. This verdict is then worth nothing.
      if (!isCurrentDocument(db, document)) return false;
      if (status === "agrees") linkQuestion(db, question.id, document.id, section!);
      if (status === "disagrees") retireActiveQuestion(db, now(), question.id, RULE_CHANGED);
      return true;
    });
    if (!isStored) return null;

    if (status === "agrees") result.linked++;
    if (status === "disagrees") result.retired++;
    // An answer that is not clear does not show that the rule changed, so the question can stay.
    if (status === "unavailable" || status === "unclear") {
      result.unchecked++;
      result.lastReason = reason;
    }
    if (isRateLimited) {
      result.unchecked += questions.length - index - 1;
      break;
    }
  }
  return result;
}

/** Links each question that already passed the gates with the same heading and the same text. */
function linkUnchangedQuestions(db: Database, documentId: number): void {
  const { sections } = parseHouseRules(getDocument(db, documentId).markdown)!;
  // A hash needs the complete text of a section, so the questions share one calculation.
  const hashed = sections.map((section) => ({ section, hash: sectionHash(section) }));
  inTransaction(db, () => {
    for (const question of listUnlinkedQuestions(db, documentId)) {
      const same = hashed.find(({ hash }) => question.sectionHashes.includes(hash));
      if (same) linkQuestion(db, question.id, documentId, same.section);
    }
  });
}

/** Gates 2, 3 and 5 on the new section text. */
async function checkQuestion(
  llm: Llm | null,
  question: UnlinkedQuestion,
  section: Section | undefined,
): Promise<Pick<Verdict, "status" | "reason"> & Partial<Verdict>> {
  if (!section) return { status: "disagrees", reason: "No section contains the quotes" };
  const { options, correctOptionIds } = question;
  const grounding = groundQuotes(question.quotes, section);
  if (!grounding.ok) return { status: "disagrees", reason: grounding.reason };
  // The question keeps its stored rules, and the result page shows them to the guest.
  if (!areSameRules(question.quotes, grounding.passages)) {
    return { status: "disagrees", reason: "A rule of the question has a new text" };
  }
  const candidate = {
    prompt: question.prompt,
    options: options.map(({ text }) => text),
    correct: correctOptionIds.map((id) => options.findIndex((option) => option.id === id)),
    quotes: grounding.passages,
  };
  const failure = checkNumbers(candidate, section);
  if (failure) return { status: "disagrees", reason: failure };

  if (llm === null) return { status: "unavailable", reason: "No LLM API key is set" };
  const verifier = {
    client: llm.client,
    models: llm.verifierModels,
    timeoutMs: llm.verifierTimeoutMs,
  };
  return verifyQuestion(verifier, section, question);
}
