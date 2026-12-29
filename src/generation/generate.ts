import { z } from "zod";
import { candidateSchema, envelopeSchema } from "../domain/candidate.ts";
import { createDuplicateGate, type Gate, runDeterministicGates } from "../domain/gates.ts";
import type { HouseRules, Section } from "../domain/house-rules.ts";
import { parseJsonOutput } from "../domain/json-output.ts";
import { type Question, toQuestion } from "../domain/question.ts";
import { type AskResult, askWithFallback, type LlmCall, type ParseResult } from "../llm/ask.ts";
import type { LlmClient } from "../llm/client.ts";
import { generatorMessages } from "./prompts.ts";
import type { GenerationBatch, GenerationStrategy } from "./strategies.ts";
import { verifyQuestion } from "./verify.ts";

/** The LLM client with the two model lists. The verifier prefers another model. */
export type Llm = {
  client: LlmClient;
  generatorModels: readonly string[];
  verifierModels: readonly string[];
  timeoutMs: number;
};

export type AcceptedQuestion = { question: Question; section: Section };

export type GenerationResult = {
  accepted: AcceptedQuestion[];
  rejections: { gate: Gate; reason: string; candidate: unknown }[];
  /** LLM failures. A rejected question is not a failure. */
  errors: string[];
  calls: LlmCall[];
};

/**
 * Generates questions and sends each one through the gates. It does not use the database.
 * It never throws for bad LLM output: the result holds the rejections and the errors.
 */
export async function generateQuestions(
  llm: Llm,
  rules: HouseRules,
  strategy: GenerationStrategy,
  bank: readonly Pick<Question, "promptKey" | "factKey">[],
): Promise<GenerationResult> {
  const result: GenerationResult = { accepted: [], rejections: [], errors: [], calls: [] };
  const findDuplicate = createDuplicateGate(bank);
  const verifier = { client: llm.client, models: llm.verifierModels, timeoutMs: llm.timeoutMs };

  // One call after the other, because free models have low rate limits.
  for (const batch of strategy.plan(rules)) {
    const answer = await askForCandidates(llm, batch);
    result.calls.push(...answer.calls);
    if (!answer.ok) {
      result.errors.push(answer.error);
      continue;
    }

    for (const candidate of answer.value) {
      const reject = (gate: Gate, reason: string) =>
        result.rejections.push({ gate, reason, candidate });

      const gates = runDeterministicGates(candidate, rules.sections);
      if (!gates.ok) {
        reject(gates.gate, gates.reason);
        continue;
      }
      const question = toQuestion(gates.candidate, gates.section);

      const verdict = await verifyQuestion(verifier, gates.section.text, question);
      result.calls.push(...verdict.calls);
      if (verdict.status !== "agrees") {
        reject("verifier", verdict.reason);
        if (verdict.status === "unavailable") result.errors.push(verdict.reason);
        continue;
      }

      const duplicate = findDuplicate(question);
      if (duplicate) {
        reject("duplicate", duplicate);
        continue;
      }
      result.accepted.push({ question, section: gates.section });
    }
  }
  return result;
}

/** One generation call. The candidates did not pass a gate yet. */
export function askForCandidates(
  { client, generatorModels, timeoutMs }: Omit<Llm, "verifierModels">,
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
