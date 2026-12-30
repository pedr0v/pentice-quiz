import { inspect } from "node:util";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { createLlmClient, RateLimitedError } from "../../src/llm/client.ts";
import { type Provider, PROVIDERS } from "../../src/llm/providers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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
function pacedClient(minIntervalMs?: number, apiKeys: ReadonlyMap<string, string> = KEYS) {
  const clock = { time: NOON, sleeps: [] as number[] };
  const client = createLlmClient(
    { apiKeys, minIntervalMs },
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

// The SDK reads each of these variables.
test("no OPENAI_* variable changes a request or writes to the console", async () => {
  const variables = {
    OPENAI_CUSTOM_HEADERS: "Authorization: Bearer openai-secret\nX-Api-Key: openai-secret",
    OPENAI_API_KEY: "openai-secret",
    OPENAI_ADMIN_KEY: "openai-secret",
    OPENAI_ORG_ID: "openai-secret",
    OPENAI_PROJECT_ID: "openai-secret",
    OPENAI_WEBHOOK_SECRET: "openai-secret",
    OPENAI_BASE_URL: "https://openai-secret.example",
    OPENAI_LOG: "debug",
  };
  for (const [name, value] of Object.entries(variables)) vi.stubEnv(name, value);
  const lines = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  const fetchSpy = answerWith(200, { choices: [{ message: { content: "Hi" } }] });
  for (const id of ["openrouter:some/model", "google:gemini"]) await complete(id);
  for (const [index, key] of ["openrouter-secret", "google-secret"].entries()) {
    const [url, init] = fetchSpy.mock.calls[index]!;
    expect(String(url)).not.toContain("openai-secret");
    expect(Object.fromEntries(new Headers(init!.headers))).toEqual({
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    });
  }
  for (const spy of lines) expect(spy).not.toHaveBeenCalled();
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
  rows.push({
    name: "third",
    baseUrl: "https://third.example/v1",
    keyVariable: "THIRD_KEY",
    minIntervalMs: 700,
  });
  onTestFinished(() => void rows.pop());
  const fetchSpy = answerWith(200, { choices: [{ message: { content: "Hi" } }] });
  const config = loadConfig({ THIRD_KEY: "third-secret", LLM_MODELS: "third:some-model" });
  const { client, clock } = pacedClient(config.llmMinIntervalMs, config.apiKeys);
  const [model] = config.generatorModels;
  await client.complete({ model: model!, messages: [], signal: AbortSignal.timeout(1000) });
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(String(url)).toBe("https://third.example/v1/chat/completions");
  expect(new Headers(init!.headers).get("authorization")).toBe("Bearer third-secret");
  await client.waitForTurn(model!);
  await client.waitForTurn(model!);
  expect(clock.sleeps).toEqual([700]);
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

  test("does not show the URL encoding of a key", async () => {
    answerWith(400, { error: { message: "Bad address: /models?key=a%2Fb%2Bc%3D" } });
    const client = createLlmClient({ apiKeys: new Map([["google", "a/b+c="]]), minIntervalMs: 0 });
    const request = { model: "google:gemini", messages: [], signal: AbortSignal.timeout(1000) };
    await expect(client.complete(request)).rejects.toThrow(/key=\[API key\]$/);
  });

  test.each([
    [{ error: { message: { text: "Overload" } } }, 'Overload"}'],
    [{ error: { message: ["Overload"] } }, '["Overload"]'],
    [{ error: { reason: "Overload" } }, '{"reason":"Overload"}'],
    [{ error: "Overload" }, "Overload"],
    [{ error: { message: "Overload", code: { valueOf: 1, toString: 1 } } }, "Overload"],
    [{ error: { message: "Overload", code: "overload" } }, "Overload"],
    [[{ error: { message: "Overload" } }], " Overload"],
    [{ error: null }, "no text"],
    [{ error: 5 }, "5"],
    [{}, "no text"],
    [[], "no text"],
    [[null], "no text"],
    [null, "no text"],
    ["Overload", "no text"],
    [5, "no text"],
    [{ choices: null }, "no text"],
    [{ choices: [null] }, "no text"],
    [{ choices: [{ message: { content: { text: "Hi" } } }] }, "no text"],
  ])("with HTTP 200 and the body %j has the reason", async (body, reason) => {
    answerWith(200, body);
    const failure = await complete().catch((cause: unknown) => cause);
    expect(failure).not.toBeInstanceOf(TypeError);
    expect(String(failure)).toMatch(/^Error: 200 /);
    expect(String(failure)).toContain(reason);
  });

  test.each([{ error: { message: { a: 1 } } }, { error: "Overload" }, null, 5, "Overload", [null]])(
    "with HTTP 503 and the body %j has the status",
    async (body) => {
      answerWith(503, body);
      await expect(complete()).rejects.toThrow(/^503 /);
    },
  );

  test("with HTTP 200 and the code 429 is a rate limit", async () => {
    const limited = { error: { code: 429, message: "Provider returned error" } };
    answerWith(200, limited, { "retry-after": "3" });
    const failure = await complete().catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(RateLimitedError);
    expect(failure).toMatchObject({
      message: "429 Provider returned error",
      retryAfterMs: 3000,
    });
    answerWith(200, { error: { code: 503, message: "Overload" } });
    expect(await complete().catch((cause: unknown) => cause)).not.toBeInstanceOf(RateLimitedError);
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
    clock.time += 500;
    // Another model of the same provider has the same limit. The interval of Google is 4500.
    await client.waitForTurn("google:other-model");
    expect(clock.sleeps).toEqual([4000]);
    await client.waitForTurn(OPENROUTER);
    expect(clock.sleeps).toEqual([4000]);
    await client.waitForTurn(OPENROUTER);
    expect(clock.sleeps).toEqual([4000, 3500]);
  });

  test.each([1000, 0])("LLM_MIN_INTERVAL_MS=%s replaces each interval", async (value) => {
    const { llmMinIntervalMs } = loadConfig({ LLM_MIN_INTERVAL_MS: String(value) });
    for (const model of [GOOGLE, OPENROUTER]) {
      const { client, clock } = pacedClient(llmMinIntervalMs);
      await client.waitForTurn(model);
      await client.waitForTurn(model);
      expect(clock.time - NOON).toBe(value);
    }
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

describe("HTTP 429 without Retry-After", () => {
  const TYPE = "type.googleapis.com/google.rpc.RetryInfo";
  const withDetails = (details: unknown) => ({
    error: { code: 429, message: "Quota", status: "RESOURCE_EXHAUSTED", details },
  });
  const other = { "@type": "type.googleapis.com/google.rpc.Help", retryDelay: "9s" };

  test.each([
    ["12s", 12_000],
    ["12.5s", 12_500],
    ["0s", 0],
    ["600s", 30_000],
    ["-5s", 0],
    ["12", 0],
    ["soon", 0],
    [12, 0],
    [null, 0],
    [{ toString: 1 }, 0],
  ])("and with the delay %j in the body waits %s ms", async (retryDelay, retryAfterMs) => {
    const body = withDetails([other, { "@type": TYPE, retryDelay }]);
    for (const shape of [body, [body]]) {
      answerWith(429, shape);
      await expect(complete("google:gemini")).rejects.toMatchObject({ retryAfterMs });
    }
  });

  test.each([undefined, null, "12s", {}, [], [null], ["12s"], [{ "@type": TYPE }], [other]])(
    "and with the details %j does not wait",
    async (details) => {
      answerWith(429, [withDetails(details)]);
      const failure = complete("google:gemini");
      await expect(failure).rejects.toMatchObject({ message: "429 Quota", retryAfterMs: 0 });
    },
  );

  test("the header is more important than the body", async () => {
    answerWith(429, withDetails([{ "@type": TYPE, retryDelay: "12s" }]), { "retry-after": "5" });
    await expect(complete()).rejects.toMatchObject({ retryAfterMs: 5000 });
  });
});
