import { ANNEX_BUILDINGS, annexMarkdown, pairs } from "../../eval/sets.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import type { LlmRequest } from "../../src/llm/client.ts";
import { asksFor, honestVerdict, isVerifierRequest } from "./fake-llm.ts";

/*
 * `node --import` loads this file, so a child process calls no real model. The stub writes the
 * seed questions, and verifies them and the paired questions correctly. The name of a model can change its answers:
 * "dead/model" does not exist, and "strict/model" rejects each question.
 * After STUB_ANSWERS answers, each call gets HTTP 429. Without the variable, there is no limit.
 */
const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(annexMarkdown(building)) as Candidate[],
);
const goodQuestions = [...seeds, ...pairs.map(({ candidate }) => candidate as Candidate)];
let answersLeft = Number(process.env.STUB_ANSWERS ?? "Infinity");

function answer(request: LlmRequest): string {
  if (!isVerifierRequest(request)) {
    return JSON.stringify({ questions: seeds.filter(({ section }) => asksFor(request, section)) });
  }
  if (request.model === "strict/model") return '{"supported": []}';
  try {
    return honestVerdict(request, goodQuestions);
  } catch {
    return '{"supported": []}'; // A bad case is not a good question.
  }
}

const fail = (status: number, message: string) =>
  Response.json({ error: { message } }, { status, headers: { "retry-after": "0" } });

globalThis.fetch = async (_, init) => {
  const request = JSON.parse(String(init?.body)) as LlmRequest;
  if (request.model === "dead/model") return fail(404, "No such model");
  if (answersLeft <= 0) return fail(429, "Daily limit");
  answersLeft--;
  return Response.json({
    choices: [{ message: { content: answer(request) } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  });
};
