import { once } from "node:events";
import { ANNEX_BUILDINGS, annexMarkdown, pairs } from "../../eval/sets.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import type { LlmRequest } from "../../src/llm/client.ts";
import { asksFor, honestVerdict, isVerifierRequest, REJECT_ALL } from "./fake-llm.ts";

/*
 * `node --import` loads this file, so a child process calls no real model. The stub writes the
 * seed questions, and verifies them and the paired questions correctly. The name of a model can change its answers:
 * "dead/model" does not exist, "strict/model" rejects each question, and "silent/model" never answers.
 * "late/model" gives no valid output for its first question, also after the repair request.
 * Google gets its code fences and its error arrays. A wrong key or address gets HTTP 401. The error of
 * "dead/model" repeats the key, as a real provider can do.
 * After STUB_ANSWERS answers, each call gets HTTP 429 with the text of a provider. Without the
 * variable, there is no limit.
 */
const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(annexMarkdown(building)) as Candidate[],
);
const goodQuestions = [...seeds, ...pairs.map(({ candidate }) => candidate as Candidate)];
let badAnswersLeft = 2;
let answersLeft = Number(process.env.STUB_ANSWERS ?? "Infinity");

function answer(request: LlmRequest): string {
  if (!isVerifierRequest(request)) {
    return JSON.stringify({ questions: seeds.filter(({ section }) => asksFor(request, section)) });
  }
  if (request.model === "strict/model") return REJECT_ALL;
  if (request.model === "late/model" && badAnswersLeft-- > 0) return "I cannot answer.";
  try {
    return honestVerdict(request, goodQuestions);
  } catch {
    return REJECT_ALL; // A bad case is not a good question.
  }
}

const ADDRESSES = {
  "https://openrouter.ai/api/v1/chat/completions": process.env.OPENROUTER_API_KEY?.trim(),
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions":
    process.env.GEMINI_API_KEY?.trim(),
};

// The body that OpenRouter sends if the provider of a free model has too many requests.
const UPSTREAM_LIMIT = {
  provider_name: "Test Provider",
  raw: "The model is temporarily rate-limited upstream.\nPlease retry shortly.",
};

const realFetch = globalThis.fetch;

globalThis.fetch = async (url, init) => {
  // The house rules of a test come from this machine.
  if (new URL(String(url)).hostname === "127.0.0.1") return realFetch(url, init);
  const isGoogle = new URL(String(url)).hostname.endsWith("googleapis.com");
  const fail = (status: number, message: string, metadata?: Record<string, string>) => {
    const body = { error: { message, metadata } };
    return Response.json(isGoogle ? [body] : body, { status, headers: { "retry-after": "0" } });
  };
  const key = ADDRESSES[String(url) as keyof typeof ADDRESSES];
  if (!key || new Headers(init?.headers).get("authorization") !== `Bearer ${key}`) {
    return fail(401, "Wrong key or address");
  }
  const request = JSON.parse(String(init?.body)) as LlmRequest;
  if (request.model === "dead/model") return fail(404, `No such model\nRefused: ${key}`);
  if (request.model === "silent/model") {
    // An AbortSignal does not keep the process open, but a real connection does.
    const connection = setInterval(() => {}, 1000);
    await once(init!.signal!, "abort");
    clearInterval(connection);
    throw init!.signal!.reason;
  }
  if (answersLeft <= 0) return fail(429, "Provider returned error", UPSTREAM_LIMIT);
  answersLeft--;
  const text = answer(request);
  const content = isGoogle ? `\`\`\`json\n${text}\n\`\`\`` : text;
  return Response.json({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  });
};
