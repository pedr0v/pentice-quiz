import { afterEach, describe, expect, test, vi } from "vitest";
import { annexMarkdown } from "../../eval/sets.ts";
import { queryAll } from "../../src/db/database.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { createLlmClient, type LlmRequest } from "../../src/llm/client.ts";
import { asksFor, honestVerdict, isVerifierRequest } from "../support/fake-llm.ts";
import { langfuseFor, startLangfuseServer } from "../support/langfuse-server.ts";
import { testApp } from "../support/test-app.ts";

/*
 * The complete app with the real LLM client and a chain from OpenRouter to Google. The OpenRouter
 * model always fails, so each answer comes from Google.
 */
const WRITER = "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free";
const GEMINI = "google:gemini-3.5-flash-lite";
const KEYS = { openrouter: "openrouter-secret", google: "google-secret" };

const seeds = readSeedCandidates(annexMarkdown("harbor-lofts")) as Candidate[];
const realFetch = globalThis.fetch;

type Reply = (init: RequestInit) => Response | Promise<Response>;

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "retry-after": "0" } });
const text = (content: string) => json(200, { choices: [{ message: { content } }] });

/** Gemini writes a code fence around its JSON. */
const geminiAnswer: Reply = (init) => {
  const request = JSON.parse(String(init.body)) as LlmRequest;
  const questions = seeds.filter(({ section }) => asksFor(request, section));
  const answer = isVerifierRequest(request)
    ? honestVerdict(request, seeds)
    : JSON.stringify({ questions });
  return text(`\`\`\`json\n${answer}\n\`\`\``);
};

const googleError =
  (code: number, message: string, status: string): Reply =>
  () =>
    json(code, [{ error: { code, message, status } }]);

const silence: Reply = ({ signal }) =>
  new Promise((_, reject) => {
    signal!.addEventListener("abort", () => reject(signal!.reason));
  });

async function runApp(openrouter: Reply, google: Reply = geminiAnswer) {
  const requests: { host: string; key: string | null; model: string }[] = [];
  vi.stubGlobal("fetch", async (url: URL | string, init: RequestInit = {}) => {
    const { hostname } = new URL(url);
    if (hostname === "127.0.0.1") return realFetch(url, init);
    const { model } = JSON.parse(String(init.body)) as LlmRequest;
    requests.push({ host: hostname, key: new Headers(init.headers).get("authorization"), model });
    return hostname === "openrouter.ai" ? openrouter(init) : google(init);
  });
  const server = await startLangfuseServer();
  const langfuse = langfuseFor(server.url);
  const app = testApp({ langfuse: langfuse.client });
  app.deps.llm = {
    client: createLlmClient({ apiKeys: new Map(Object.entries(KEYS)), minIntervalMs: 0 }),
    generatorModels: [WRITER, GEMINI],
    verifierModels: [WRITER, GEMINI],
    timeoutMs: 50,
    verifierTimeoutMs: 50,
  };
  const { slug } = await app.registerAnnex("harbor-lofts");
  const { body } = await app.ops("GET", `/api/buildings/${slug}/generations`);
  const jobs = await app.ops("GET", "/api/jobs");
  await langfuse.stop();
  return { app, server, requests, run: body.runs[0], responses: [body, jobs.body] };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the second provider answers", () => {
  test.each<[string, Reply]>([
    ["a timeout", silence],
    ["HTTP 429", () => json(429, { error: { message: "Rate limit" } })],
    ["HTTP 503", () => json(503, { error: { message: "No provider" } })],
    ["a wrong shape", () => text('{"answer": 42}')],
  ])("after %s of the first one", async (_, failure) => {
    const { requests, run, server } = await runApp(failure);
    expect(run).toMatchObject({
      status: "completed",
      generatorModel: GEMINI,
      verifierModel: GEMINI,
    });
    expect(run.accepted).toBeGreaterThan(0);

    // Each key goes only to its own provider, also inside one chain.
    const kinds = new Set(requests.map((request) => JSON.stringify(request)));
    expect([...kinds].toSorted().map((kind) => JSON.parse(kind))).toEqual([
      {
        host: "generativelanguage.googleapis.com",
        key: "Bearer google-secret",
        model: "gemini-3.5-flash-lite",
      },
      {
        host: "openrouter.ai",
        key: "Bearer openrouter-secret",
        model: "nvidia/nemotron-3-ultra-550b-a55b:free",
      },
    ]);

    const observations = server
      .spans()
      .filter(({ attributes }) => attributes["langfuse.observation.type"] === "generation")
      .map(({ attributes }) =>
        [
          attributes["langfuse.observation.metadata.provider"],
          attributes["langfuse.observation.model.name"],
        ].join(" "),
      );
    expect(new Set(observations)).toEqual(
      new Set([
        "openrouter nvidia/nemotron-3-ultra-550b-a55b:free",
        "google gemini-3.5-flash-lite",
      ]),
    );
  });
});

test("the stored errors name the provider and have its text", async () => {
  const { app, run } = await runApp(
    () => json(503, { error: { message: "No provider" } }),
    googleError(503, "This model is currently experiencing high demand.", "UNAVAILABLE"),
  );
  const message = `${WRITER}: 503 No provider | ${GEMINI}: 503 This model is currently experiencing high demand.`;
  expect(run).toMatchObject({ status: "failed", generatorModel: null });
  expect(run.error).toContain(message);
  expect(app.logs.join("\n")).toContain(message);
});

test("a rejection without a verdict names the provider", async () => {
  const { app } = await runApp(
    () => json(503, { error: { message: "No provider" } }),
    (init) =>
      isVerifierRequest(JSON.parse(String(init.body)) as LlmRequest)
        ? googleError(503, "High demand", "UNAVAILABLE")(init)
        : geminiAnswer(init),
  );
  const rows = queryAll<{ reason: string }>(
    app.deps.db,
    "SELECT reason FROM generation_rejections WHERE gate = 'verifier'",
  );
  expect(rows[0]!.reason).toContain(`${GEMINI}: 503 High demand`);
});

test("no key goes to a log, a stored row, a response or Langfuse", async () => {
  // Each provider repeats the key of its request in each error.
  const repeatKey: Reply = (init) =>
    json(401, { error: { message: `Refused: ${new Headers(init.headers).get("authorization")}` } });
  const { app, server, responses } = await runApp(repeatKey, (init) =>
    isVerifierRequest(JSON.parse(String(init.body)) as LlmRequest)
      ? repeatKey(init)
      : geminiAnswer(init),
  );
  const tables = queryAll<{ name: string }>(
    app.deps.db,
    "SELECT name FROM sqlite_schema WHERE type = 'table'",
  );
  const places = {
    logs: app.logs,
    rows: tables.map(({ name }) => queryAll(app.deps.db, `SELECT * FROM "${name}"`)),
    responses,
    langfuse: server.requests.map(({ body }) => body),
  };
  for (const content of Object.values(places)) {
    const written = JSON.stringify(content);
    expect(written).toContain("Refused: Bearer [API key]");
    for (const key of Object.values(KEYS)) expect(written).not.toContain(key);
  }
});
