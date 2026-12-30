import { setTimeout as sleep } from "node:timers/promises";
import OpenAI, { APIError, RateLimitError } from "openai";

export type LlmMessage = { role: "system" | "user" | "assistant"; content: string };

export type LlmRequest = { model: string; messages: LlmMessage[]; signal: AbortSignal };

export type LlmResponse = { text: string; promptTokens: number; completionTokens: number };

/** The tests replace this interface with a fake. */
export interface LlmClient {
  /**
   * Waits until the rate limit permits a call, and not less than `delayMs`.
   * It is not a part of `complete`, so a wait does not use the time limit of the call.
   */
  waitForTurn(delayMs?: number): Promise<void>;
  complete(request: LlmRequest): Promise<LlmResponse>;
}

/** HTTP 429. The same model can answer after the delay. */
export class RateLimitedError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

const MAX_RETRY_AFTER_MS = 30_000;
const MAX_ERROR_LENGTH = 400;

type Clock = { now: () => number; sleep: (ms: number) => Promise<unknown> };
const systemClock: Clock = { now: Date.now, sleep };

export function createOpenRouterClient(
  { apiKey, minIntervalMs }: { apiKey: string; minIntervalMs: number },
  clock: Clock = systemClock,
): LlmClient {
  const openai = new OpenAI({
    apiKey,
    baseURL: "https://openrouter.ai/api/v1",
    // The fallback chain decides about the next try, so the SDK must not retry.
    maxRetries: 0,
    // The SDK reads these values from OPENAI_* variables. They must not go to OpenRouter.
    organization: null,
    project: null,
  });
  let nextTurn = 0;

  return {
    async waitForTurn(delayMs = 0) {
      const now = clock.now();
      const turn = Math.max(nextTurn, now + delayMs);
      // The next caller gets a later turn, also if it asks before this wait ends.
      nextTurn = turn + minIntervalMs;
      if (turn > now) await clock.sleep(turn - now);
    },

    async complete({ model, messages, signal }) {
      const completion = await openai.chat.completions
        .create({ model, messages }, { signal })
        .catch((error: unknown) => {
          if (!(error instanceof APIError)) throw error;
          const message = describeError(error.message, error.error);
          if (!(error instanceof RateLimitError)) throw new Error(message, { cause: error });
          const delay = parseRetryAfter(error.headers.get("retry-after"), clock.now());
          throw new RateLimitedError(message, delay);
        });
      const text = completion.choices?.[0]?.message?.content;
      if (!text) {
        // OpenRouter can answer 200 with an error object and no choices.
        const { error } = completion as { error?: { message?: string } };
        throw new Error(describeError(error?.message ?? "The model returned no text", error));
      }
      return {
        text,
        promptTokens: completion.usage?.prompt_tokens ?? 0,
        completionTokens: completion.usage?.completion_tokens ?? 0,
      };
    },
  };
}

/**
 * Adds the reason of the provider, for example "429 Provider returned error (Google AI Studio: The
 * model is temporarily rate-limited upstream)". The text is not trusted and goes to the log, the
 * database and the desk, so it is one line with a limit.
 */
function describeError(message: string, body: unknown): string {
  const { metadata } = (body ?? {}) as {
    metadata?: { provider_name?: unknown; raw?: unknown } | null;
  };
  const reason = [metadata?.provider_name, metadata?.raw]
    .filter((part) => typeof part === "string" && part.trim() !== "")
    .join(": ");
  const text = reason === "" ? message : `${message} (${reason})`;
  // \p{C} also has the control characters that can change the terminal.
  const line = text.replace(/[\s\p{C}]+/gu, " ").trim();
  return line.length > MAX_ERROR_LENGTH ? `${line.slice(0, MAX_ERROR_LENGTH)}…` : line;
}

/** The header holds seconds or a date. Without a valid header, only the interval applies. */
function parseRetryAfter(header: string | null, now: number): number {
  if (header === null) return 0;
  const seconds = Number(header);
  const delay = Number.isNaN(seconds) ? Date.parse(header) - now : seconds * 1000;
  return Number.isNaN(delay) ? 0 : Math.min(Math.max(delay, 0), MAX_RETRY_AFTER_MS);
}
