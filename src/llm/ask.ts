import { type LlmClient, type LlmMessage, RateLimitedError } from "./client.ts";

/** One HTTP call to the LLM, for the logs, the traces and the eval. */
export type LlmCall = {
  purpose: "generate" | "verify";
  model: string;
  outcome: "ok" | "invalid_output" | "error";
  error?: string;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export type AskResult<T> =
  | { ok: true; value: T; model: string; calls: LlmCall[] }
  | { ok: false; error: string; calls: LlmCall[] };

export type AskInput<T> = {
  client: LlmClient;
  models: readonly string[];
  timeoutMs: number;
  purpose: LlmCall["purpose"];
  messages: LlmMessage[];
  parse: (output: string) => ParseResult<T>;
};

/**
 * Tries the models in order. Each model gets one repair request if its output is not valid.
 * A timeout or an HTTP error goes directly to the next model. HTTP 429 is the exception:
 * the same model gets the same request one more time, after the wait that the server asks for.
 */
export async function askWithFallback<T>(input: AskInput<T>): Promise<AskResult<T>> {
  const calls: LlmCall[] = [];

  for (const model of input.models) {
    let messages = input.messages;
    for (const isRepair of [false, true]) {
      let { text, call, retryAfterMs } = await completeOnce(input, model, messages);
      calls.push(call);
      if (retryAfterMs !== undefined) {
        ({ text, call } = await completeOnce(input, model, messages, retryAfterMs));
        calls.push(call);
      }
      if (text === null) break;

      const parsed = input.parse(text);
      if (parsed.ok) return { ok: true, value: parsed.value, model, calls };

      call.outcome = "invalid_output";
      call.error = parsed.error;
      if (!isRepair) messages = [...messages, ...repairMessages(text, parsed.error)];
    }
  }

  const errors = calls.map(({ model, error }) => `${model}: ${error}`);
  return { ok: false, error: `No model gave a valid output. ${errors.join(" | ")}`, calls };
}

async function completeOnce<T>(
  { client, timeoutMs, purpose }: AskInput<T>,
  model: string,
  messages: LlmMessage[],
  delayMs?: number,
): Promise<{ text: string | null; call: LlmCall; retryAfterMs?: number }> {
  await client.waitForTurn(delayMs);
  const startedAt = performance.now();
  const call: LlmCall = {
    purpose,
    model,
    outcome: "ok",
    latencyMs: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
  const signal = AbortSignal.timeout(timeoutMs);
  let text: string | null = null;
  let retryAfterMs: number | undefined;
  try {
    const response = await client.complete({ model, messages, signal });
    text = response.text;
    call.promptTokens = response.promptTokens;
    call.completionTokens = response.completionTokens;
  } catch (error) {
    if (error instanceof RateLimitedError) retryAfterMs = error.retryAfterMs;
    call.outcome = "error";
    call.error = signal.aborted
      ? `Timeout after ${timeoutMs} ms`
      : error instanceof Error
        ? error.message
        : String(error);
  }
  call.latencyMs = Math.round(performance.now() - startedAt);
  return { text, call, retryAfterMs };
}

function repairMessages(output: string, error: string): LlmMessage[] {
  return [
    { role: "assistant", content: output },
    {
      role: "user",
      content: `Your output is not valid:\n${error}\n\nReturn the complete corrected JSON object and nothing else.`,
    },
  ];
}
