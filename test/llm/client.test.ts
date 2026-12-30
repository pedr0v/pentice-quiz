import { afterEach, describe, expect, test, vi } from "vitest";
import { createOpenRouterClient } from "../../src/llm/client.ts";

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

/** A client with a fake clock. `sleep` moves the clock and does not wait. */
function pacedClient(minIntervalMs = 3500) {
  const clock = { time: NOON, sleeps: [] as number[] };
  const client = createOpenRouterClient(
    { apiKey: "test-key", minIntervalMs },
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

const complete = () =>
  pacedClient().client.complete({
    model: "some/model:free",
    messages: [{ role: "user", content: "Hello" }],
    signal: AbortSignal.timeout(1000),
  });

test("sends the request to OpenRouter and returns the text with the token counts", async () => {
  const fetchSpy = answerWith(200, {
    choices: [{ message: { content: "Hi" } }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  });
  expect(await complete()).toEqual({ text: "Hi", promptTokens: 3, completionTokens: 2 });
  const [url, init] = fetchSpy.mock.calls[0]!;
  expect(String(url)).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(JSON.parse(init!.body as string)).toMatchObject({ model: "some/model:free" });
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

describe("waitForTurn", () => {
  test("keeps the interval between two calls, and an idle client does not wait", async () => {
    const { client, clock } = pacedClient();
    await client.waitForTurn();
    expect(clock.sleeps).toEqual([]);
    clock.time += 1000;
    await client.waitForTurn();
    expect(clock.sleeps).toEqual([2500]);
    clock.time += 10_000;
    await client.waitForTurn();
    expect(clock.sleeps).toEqual([2500]);
  });

  test("gives two simultaneous callers different turns", async () => {
    const { client, clock } = pacedClient();
    await Promise.all([client.waitForTurn(), client.waitForTurn(), client.waitForTurn()]);
    expect(clock.time - NOON).toBe(7000);
  });

  test("waits for the delay that the server asked for", async () => {
    const { client, clock } = pacedClient();
    await client.waitForTurn();
    await client.waitForTurn(12_000);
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
