import { setImmediate as nextTurn } from "node:timers/promises";
import { z } from "zod";
import { candidateSchema, envelopeSchema } from "../domain/candidate.ts";
import { type DuplicateGate, type Gate, runDeterministicGates } from "../domain/gates.ts";
import type { Section } from "../domain/house-rules.ts";
import { parseJsonOutput } from "../domain/json-output.ts";
import { type Question, toQuestion } from "../domain/question.ts";
import type { Random } from "../domain/random.ts";
import { type AskResult, askWithFallback, type LlmCall, type ParseResult } from "../llm/ask.ts";
import type { LlmClient } from "../llm/client.ts";
import { generatorMessages } from "./prompts.ts";
import type { GenerationBatch } from "./strategies.ts";
import { type Verdict, verifyQuestion } from "./verify.ts";

/** The LLM client with the two model lists. The verifier prefers another model. */
export type Llm = {
  client: LlmClient;
  generatorModels: readonly string[];
  verifierModels: readonly string[];
  /** The limit of one generator call. */
  timeoutMs: number;
  /**
   * A verifier call reads one section and writes quotes and decisions for one question. That is less than
   * a batch of questions, so it can have a lower limit.
   */
  verifierTimeoutMs: number;
};

export type AcceptedQuestion = { question: Question; section: Section };

export type Rejection = { gate: Gate; reason: string; candidate: unknown };

export type BatchResult = {
  /** All questions of the output, in their order. The eval sends them through the gates again. */
  candidates: unknown[];
  accepted: AcceptedQuestion[];
  rejections: Rejection[];
  /** LLM failures. A rejected question is not a failure. */
  errors: string[];
  calls: LlmCall[];
  /** One status for each question that the verifier received. */
  verdicts: Verdict["status"][];
  /** The candidates that no gate checked, because the batch stopped at a limit. */
  skipped: unknown[];
  /** A rate limit is the reason for no answer, so the batch stopped early. */
  isRateLimited: boolean;
};

/**
 * Makes one generation call and sends each candidate through the gates. It does not use the
 * database. It never throws for bad LLM output: the result holds the rejections and the errors.
 */
export async function generateBatch(
  llm: Llm,
  input: {
    sections: readonly Section[];
    batch: GenerationBatch;
    duplicates: DuplicateGate;
    /** Decides the order of the options. */
    random: Random;
    /** The batch sends no new question to the verifier after this number of calls. */
    maxCalls: number;
  },
): Promise<BatchResult> {
  const { sections, batch, duplicates, random, maxCalls } = input;
  const result: BatchResult = {
    candidates: [],
    accepted: [],
    rejections: [],
    errors: [],
    calls: [],
    verdicts: [],
    skipped: [],
    isRateLimited: false,
  };
  const verifier = {
    client: llm.client,
    models: llm.verifierModels,
    timeoutMs: llm.verifierTimeoutMs,
  };

  const answer = await askForCandidates(llm, batch);
  result.calls.push(...answer.calls);
  if (!answer.ok) {
    result.errors.push(answer.error);
    return { ...result, isRateLimited: answer.isRateLimited };
  }
  result.candidates = answer.value;

  for (const [index, candidate] of answer.value.entries()) {
    // A model can write many more questions than the prompt asks for.
    if (result.calls.length >= maxCalls) {
      return { ...result, skipped: answer.value.slice(index) };
    }
    // The gates read the complete section and never wait, so many rejections would block the app.
    await nextTurn();
    const reject = (gate: Gate, reason: string) =>
      result.rejections.push({ gate, reason, candidate });

    const gates = runDeterministicGates(candidate, sections);
    if (!gates.ok) {
      reject(gates.gate, gates.reason);
      continue;
    }
    const question = toQuestion(gates.candidate, gates.section, random);

    // The duplicate check costs nothing. The verifier costs one LLM call.
    const duplicate = duplicates.check(question);
    if (duplicate) {
      reject("duplicate", duplicate);
      continue;
    }

    const verdict = await verifyQuestion(verifier, gates.section, question);
    result.calls.push(...verdict.calls);
    result.verdicts.push(verdict.status);
    if (verdict.status !== "agrees") {
      reject("verifier", verdict.reason);
      if (verdict.status === "unavailable") result.errors.push(verdict.reason);
      if (verdict.isRateLimited) {
        return { ...result, skipped: answer.value.slice(index + 1), isRateLimited: true };
      }
      continue;
    }
    duplicates.record(question);
    result.accepted.push({ question, section: gates.section });
  }
  return result;
}

/** One generation call. The candidates did not pass a gate yet. */
export function askForCandidates(
  { client, generatorModels, timeoutMs }: Omit<Llm, "verifierModels" | "verifierTimeoutMs">,
  batch: GenerationBatch,
): Promise<AskResult<unknown[]>> {
  return askWithFallback({
    client,
    models: generatorModels,
    timeoutMs,
    purpose: "generate",
    messages: generatorMessages(batch),
    parse: parseCandidates,
  });
}

/** The output is valid if the envelope is valid and at least one question has the right shape. */
function parseCandidates(output: string): ParseResult<unknown[]> {
  const envelope = parseJsonOutput(output, envelopeSchema);
  if (!envelope.ok) return envelope;
  const { questions } = envelope.value;
  if (questions.some((question) => candidateSchema.safeParse(question).success)) {
    return { ok: true, value: questions };
  }
  const reason = z.prettifyError(candidateSchema.safeParse(questions[0]).error!);
  return { ok: false, error: `No question has the right shape. First question: ${reason}` };
}
