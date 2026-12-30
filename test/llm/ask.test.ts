import { describe, expect, test } from "vitest";
import { z } from "zod";
import { parseJsonOutput } from "../../src/domain/json-output.ts";
import { askWithFallback } from "../../src/llm/ask.ts";
import { RateLimitedError } from "../../src/llm/client.ts";
import { fakeClient, type FakeReply, HANG } from "../support/fake-llm.ts";

const schema = z.object({ value: z.number() });
const GOOD = '{"value": 1}';

async function ask(...replies: FakeReply[]) {
  const client = fakeClient(() => replies.shift()!);
  const result = await askWithFallback({
    client,
    models: ["test:model-a", "test:model-b"],
    timeoutMs: 20,
    purpose: "generate",
    messages: [{ role: "user", content: "Give a value." }],
    parse: (output) => parseJsonOutput(output, schema),
  });
  return { result, requests: client.requests, delays: client.delays };
}

const outcomes = ({ calls }: { calls: { model: string; outcome: string }[] }) =>
  calls.map(({ model, outcome }) => `${model} ${outcome}`);

test("the first model answers", async () => {
  const { result } = await ask(GOOD);
  expect(result).toMatchObject({ ok: true, value: { value: 1 }, model: "test:model-a" });
  expect(result.calls[0]).toMatchObject({ promptTokens: 100, completionTokens: 20 });
});

test("an invalid output gets one repair request with the validation error", async () => {
  const { result, requests } = await ask('{"value": "one"}', GOOD);
  expect(result).toMatchObject({ ok: true, model: "test:model-a" });
  expect(requests[1]!.messages).toHaveLength(3);
  expect(requests[1]!.messages[1]).toEqual({ role: "assistant", content: '{"value": "one"}' });
  expect(requests[1]!.messages[2]!.content).toContain("expected number");
});

test("the next model starts without the messages of the failed repair", async () => {
  const { result, requests } = await ask("no", "still no", GOOD);
  expect(result).toMatchObject({ ok: true, model: "test:model-b" });
  expect(outcomes(result)).toEqual([
    "test:model-a invalid_output",
    "test:model-a invalid_output",
    "test:model-b ok",
  ]);
  expect(requests[2]!.messages).toHaveLength(1);
});

test("a timeout goes to the next model without a repair request", async () => {
  const { result } = await ask(HANG, GOOD);
  expect(result).toMatchObject({ ok: true, model: "test:model-b" });
  expect(result.calls[0]).toMatchObject({ outcome: "error", error: "Timeout after 20 ms" });
});

test("HTTP 429 gives the same model one more try after the delay", async () => {
  const limited = new RateLimitedError("Rate limit", 7000);
  const { result, delays } = await ask(limited, GOOD);
  expect(result).toMatchObject({ ok: true, model: "test:model-a" });
  expect(outcomes(result)).toEqual(["test:model-a error", "test:model-a ok"]);
  expect(delays).toEqual([0, 7000]);
});

test("a second HTTP 429 goes to the next model", async () => {
  const limited = new RateLimitedError("Rate limit", 7000);
  const { result, delays } = await ask(limited, limited, GOOD);
  expect(outcomes(result)).toEqual(["test:model-a error", "test:model-a error", "test:model-b ok"]);
  expect(delays).toEqual([0, 7000, 0]);
});

test("the result holds all errors if each model fails", async () => {
  const { result } = await ask(new Error("429 rate limit"), HANG);
  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain("test:model-a: 429 rate limit");
  expect(!result.ok && result.error).toContain("test:model-b: Timeout");
});

test("the error of a parser is one short line in the call, the request and the result", async () => {
  const parse = () => ({ ok: false as const, error: `Bad\n\u001b${"key ".repeat(50_000)}` });
  const client = fakeClient(() => "output");
  const result = await askWithFallback({
    client,
    models: ["test:model-a"],
    timeoutMs: 20,
    purpose: "verify",
    messages: [],
    parse,
  });
  expect(result.calls[0]!.error).toMatch(/^Bad (key )+…$/);
  expect(!result.ok && result.error.length).toBeLessThan(1200);
  expect(!result.ok && result.error).not.toMatch(/\p{C}/u);
  expect(client.requests[1]!.messages.at(-1)!.content.length).toBeLessThan(700);
});

describe("the result says if a rate limit is the reason for no answer", () => {
  const limited = new RateLimitedError("Rate limit", 7000);
  test.each<[string, boolean, FakeReply[]]>([
    ["each model gave HTTP 429", true, [limited, limited, limited, limited]],
    ["a removed model is after the limited one", true, [limited, limited, new Error("404")]],
    ["a removed model is before the limited one", true, [new Error("404"), limited, limited]],
    ["the other model timed out", true, [HANG, limited, limited]],
    ["the second try timed out", true, [limited, HANG, new Error("404")]],
    ["no model gave HTTP 429", false, [new Error("404"), HANG]],
    // A model that writes text has no daily limit, so the next question can work.
    ["a model wrote an invalid output", false, [limited, limited, "no", "still no"]],
  ])("%s", async (_, isRateLimited, replies) => {
    expect((await ask(...replies)).result).toMatchObject({ ok: false, isRateLimited });
  });
});
