import { inspect } from "node:util";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { createLlmClient } from "../../src/llm/client.ts";
import { type Provider, PROVIDERS } from "../../src/llm/providers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Replaces the network with one fixed answer. */
function answerWith(status: number, body: unknown, headers: Record<string, string> = {}) {
  const fetchSpy = vi.fn<typeof fetch>(async () => Response.json(body, { status, headers }));
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

const NOON = Date.parse("2026-06-01T12:00:00.000Z");

const KEYS = new Map([
  ["openrouter", "openrouter-secret"],
  ["google", "google-secret"],
]);

/** A client with a fake clock. `sleep` moves the clock and does not wait. */
function pacedClient(minIntervalMs = 3500) {
  const clock = { time: NOON, sleeps: [] as number[] };
  const client = createLlmClient(
    { apiKeys: KEYS, minIntervalMs },
    {
      now: () => clock.time,
      sleep: async (ms) => {
        clock.sleeps.push(ms);
        clock.time += ms;
      },
    },
  );
  return { client, clock };
}

const complete = (model = "openrouter:some/model:free") =>
  pacedClient().client.complete({
    model,
    messages: [{ role: "user", content: "Hello" }],
    signal: AbortSignal.timeout(1000),
  });

test.each([
  [
    "openrouter:some/model:free",
    "https://openrouter.ai/api/v1/chat/completions",
    "openrouter-secret",
    "some/model:free",
  ],
  [
    "google:gemini-3.5-flash-lite",
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    "google-secret",
    "gemini-3.5-flash-lite",
  ],
])("sends %s to its provider and returns the text", async (id, address, key, model) => {
  const fetchSpy = answerWith(200, {
    choices: [{ message: { content: "Hi" } }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  });
  expect(await complete(id)).toEqual({ text: "Hi", promptTokens: 3, completionTokens: 2 });
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(String(url)).toBe(address);
  expect(new Headers(init!.headers).get("authorization")).toBe(`Bearer ${key}`);
  expect(JSON.parse(init!.body as string)).toMatchObject({ model });
  // No other part of the request has the key of the other provider.
  const [other] = [...KEYS.values()].filter((value) => value !== key);
  expect(JSON.stringify([url, init, [...new Headers(init!.headers)]])).not.toContain(other);
});

test("a model whose provider has no key gets no request", async () => {
  const fetchSpy = answerWith(200, {});
  const apiKeys = new Map([["openrouter", "openrouter-secret"]]);
  const client = createLlmClient({ apiKeys, minIntervalMs: 0 });
  const request = { model: "google:gemini", messages: [], signal: AbortSignal.timeout(1000) };
  await expect(client.complete(request)).rejects.toThrow("google:gemini has no API key");
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("a third provider needs only one more row", async () => {
  const rows = PROVIDERS as Provider[];
  rows.push({ name: "third", baseUrl: "https://third.example/v1", keyVariable: "THIRD_KEY" });
  onTestFinished(() => void rows.pop());
  const fetchSpy = answerWith(200, { choices: [{ message: { content: "Hi" } }] });
  const config = loadConfig({ THIRD_KEY: "third-secret", LLM_MODELS: "third:some-model" });
  const client = createLlmClient({ apiKeys: config.apiKeys, minIntervalMs: 0 });
  const [model] = config.generatorModels;
  await client.complete({ model: model!, messages: [], signal: AbortSignal.timeout(1000) });
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(String(url)).toBe("https://third.example/v1/chat/completions");
  expect(new Headers(init!.headers).get("authorization")).toBe("Bearer third-secret");
});

test("does not retry, because the fallback chain does", async () => {
  const fetchSpy = answerWith(429, { error: { message: "Rate limit" } });
  await expect(complete()).rejects.toThrow("Rate limit");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

describe("an error of the provider", () => {
  const raw =
    "some/model:free is temporarily rate-limited upstream.\r\n\u001B[31mPlease retry shortly.";
  const error = (metadata: unknown) => ({
    error: { message: "Provider returned error", metadata },
  });

  test.each([429, 502, 200])("with HTTP %s has the reason in one line", async (status) => {
    answerWith(status, error({ raw, provider_name: "Some Provider" }));
    await expect(complete()).rejects.toThrow(
      "Provider returned error (Some Provider: some/model:free is temporarily rate-limited " +
        "upstream. [31mPlease retry shortly.)",
    );
  });

  test.each([null, {}, { raw: { code: 1 } }, { raw: " " }])(
    "with the metadata %j keeps its message",
    async (metadata) => {
      answerWith(429, error(metadata));
      await expect(complete()).rejects.toThrow(/Provider returned error$/);
    },
  );

  test.each([
    [503, "This model is currently experiencing high demand.\nPlease try again.", "UNAVAILABLE"],
    [429, "You exceeded your current quota.\nPlease check your plan.", "RESOURCE_EXHAUSTED"],
  ])("in the array of Google with HTTP %s has the text", async (code, message, status) => {
    answerWith(code, [{ error: { code, message, status } }]);
    await expect(complete("google:gemini-3.5-flash-lite")).rejects.toThrow(
      new RegExp(`^${code} ${message.replace("\n", " ")}$`),
    );
  });

  test("in an empty array has the status", async () => {
    answerWith(503, []);
    await expect(complete("google:gemini-3.5-flash-lite")).rejects.toThrow(/^503 /);
  });

  test.each([
    ["message", 401, { error: { message: "Wrong key: google-secret." } }],
    ["array", 400, [{ error: { message: "Wrong key: google-secret." } }]],
    ["metadata", 429, { error: { message: "Error", metadata: { raw: "Key: google-secret." } } }],
    ["answer with HTTP 200", 200, { error: { message: "Wrong key: google-secret." } }],
  ])("does not show the key of the %s", async (_, status, body) => {
    answerWith(status, body);
    const reason = await complete("google:gemini-3.5-flash-lite").catch(
      (failure: unknown) => failure,
    );
    // `inspect` also shows the cause of the error.
    expect(inspect(reason)).toContain("[API key].");
    expect(inspect(reason)).not.toContain("google-secret");
  });

  test("does not show a key that is no valid header", async () => {
    const client = createLlmClient({
      apiKeys: new Map([["google", "secret\nkey"]]),
      minIntervalMs: 0,
    });
    const request = { model: "google:gemini", messages: [], signal: AbortSignal.timeout(1000) };
    const reason = await client.complete(request).catch((failure: unknown) => failure);
    expect(reason).toBeInstanceOf(Error);
    expect(inspect(reason)).not.toMatch(/secret/);
  });

  test("has a limit for its length", async () => {
    answerWith(429, error({ raw: "long ".repeat(10_000) }));
    const { message } = await complete().then(
      () => new Error("No error"),
      (reason: Error) => reason,
    );
    expect(message).toHaveLength(401);
  });
});

test("an answer without text is an error", async () => {
  answerWith(200, { error: { message: "The provider is down" } });
  await expect(complete()).rejects.toThrow("The provider is down");
  answerWith(200, { choices: [{ message: { content: "" } }] });
  await expect(complete()).rejects.toThrow("no text");
});

const OPENROUTER = "openrouter:some/model";
const GOOGLE = "google:some-model";

describe("waitForTurn", () => {
  test("keeps the interval between two calls, and an idle client does not wait", async () => {
    const { client, clock } = pacedClient();
    await client.waitForTurn(OPENROUTER);
    expect(clock.sleeps).toEqual([]);
    clock.time += 1000;
    await client.waitForTurn(OPENROUTER);
    expect(clock.sleeps).toEqual([2500]);
    clock.time += 10_000;
    await client.waitForTurn(OPENROUTER);
    expect(clock.sleeps).toEqual([2500]);
  });

  test("keeps the interval of each provider separately", async () => {
    const { client, clock } = pacedClient();
    await client.waitForTurn(GOOGLE);
    await client.waitForTurn(OPENROUTER);
    expect(clock.sleeps).toEqual([]);
    clock.time += 1000;
    // Another model of the same provider has the same limit.
    await client.waitForTurn("google:other-model");
    expect(clock.sleeps).toEqual([2500]);
    await client.waitForTurn(OPENROUTER);
    expect(clock.sleeps).toEqual([2500]);
    await client.waitForTurn(OPENROUTER);
    expect(clock.sleeps).toEqual([2500, 3500]);
  });

  test("gives two simultaneous callers different turns", async () => {
    const { client, clock } = pacedClient();
    await Promise.all([
      client.waitForTurn(OPENROUTER),
      client.waitForTurn(OPENROUTER),
      client.waitForTurn(OPENROUTER),
    ]);
    expect(clock.time - NOON).toBe(7000);
  });

  test("waits for the delay that the server asked for", async () => {
    const { client, clock } = pacedClient();
    await client.waitForTurn(OPENROUTER);
    await client.waitForTurn(OPENROUTER, 12_000);
    expect(clock.sleeps).toEqual([12_000]);
  });
});

test.each([
  ["7", 7000],
  ["600", 30_000],
  ["-5", 0],
  ["Mon, 01 Jun 2026 12:00:20 GMT", 20_000],
  ["soon", 0],
  [undefined, 0],
])("HTTP 429 with Retry-After %s gives a delay of %s ms", async (header, retryAfterMs) => {
  answerWith(
    429,
    { error: { message: "Rate limit" } },
    header === undefined ? {} : { "retry-after": header },
  );
  await expect(complete()).rejects.toMatchObject({ retryAfterMs });
});
