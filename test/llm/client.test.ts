import { afterEach, expect, test, vi } from "vitest";
import { createOpenRouterClient } from "../../src/llm/client.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Replaces the network with one fixed answer. */
function answerWith(status: number, body: unknown) {
  const fetchSpy = vi.fn<typeof fetch>(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

const complete = () =>
  createOpenRouterClient("test-key").complete({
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

test("an answer without text is an error", async () => {
  answerWith(200, { error: { message: "The provider is down" } });
  await expect(complete()).rejects.toThrow("The provider is down");
  answerWith(200, { choices: [{ message: { content: "" } }] });
  await expect(complete()).rejects.toThrow("no text");
});
