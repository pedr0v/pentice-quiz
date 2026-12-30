import { once } from "node:events";
import { ANNEX_BUILDINGS, annexMarkdown, pairs } from "../../eval/sets.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import type { LlmRequest } from "../../src/llm/client.ts";
import { asksFor, honestVerdict, isVerifierRequest } from "./fake-llm.ts";

/*
 * `node --import` loads this file, so a child process calls no real model. The stub writes the
 * seed questions, and verifies them and the paired questions correctly. The name of a model can change its answers:
 * "dead/model" does not exist, "strict/model" rejects each question, and "silent/model" never answers.
 * After STUB_ANSWERS answers, each call gets HTTP 429 with the text of a provider. Without the
 * variable, there is no limit.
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

const fail = (status: number, message: string, metadata?: Record<string, string>) =>
  Response.json({ error: { message, metadata } }, { status, headers: { "retry-after": "0" } });

// The body that OpenRouter sends if the provider of a free model has too many requests.
const UPSTREAM_LIMIT = {
  provider_name: "Test Provider",
  raw: "The model is temporarily rate-limited upstream.\nPlease retry shortly.",
};

const realFetch = globalThis.fetch;

globalThis.fetch = async (url, init) => {
  // The house rules of a test come from this machine.
  if (new URL(String(url)).hostname === "127.0.0.1") return realFetch(url, init);
  const request = JSON.parse(String(init?.body)) as LlmRequest;
  if (request.model === "dead/model") return fail(404, "No such model");
  if (request.model === "silent/model") {
    // An AbortSignal does not keep the process open, but a real connection does.
    const connection = setInterval(() => {}, 1000);
    await once(init!.signal!, "abort");
    clearInterval(connection);
    throw init!.signal!.reason;
  }
  if (answersLeft <= 0) return fail(429, "Provider returned error", UPSTREAM_LIMIT);
  answersLeft--;
  return Response.json({
    choices: [{ message: { content: answer(request) } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  });
};
