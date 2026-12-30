import { setTimeout as sleep } from "node:timers/promises";
import OpenAI, { APIError, RateLimitError } from "openai";
import { type Provider, PROVIDERS, splitModelId } from "./providers.ts";

export type LlmMessage = { role: "system" | "user" | "assistant"; content: string };

/** `model` is `<provider>:<model>`. */
export type LlmRequest = { model: string; messages: LlmMessage[]; signal: AbortSignal };

export type LlmResponse = { text: string; promptTokens: number; completionTokens: number };

/** The tests replace this interface with a fake. */
export interface LlmClient {
  /**
   * Waits until the rate limit of the provider permits a call, and not less than `delayMs`.
   * It is not a part of `complete`, so a wait does not use the time limit of the call.
   */
  waitForTurn(model: string, delayMs?: number): Promise<void>;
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

/** Sends each request to the provider of its model. Thus one fallback chain can cross providers. */
export function createLlmClient(
  { apiKeys, minIntervalMs }: { apiKeys: ReadonlyMap<string, string>; minIntervalMs: number },
  clock: Clock = systemClock,
): LlmClient {
  // Each client has one key, one base URL and its own turns.
  const clients = new Map(
    PROVIDERS.flatMap((provider) => {
      const apiKey = apiKeys.get(provider.name);
      if (apiKey === undefined) return [];
      return [[provider.name, createProviderClient(provider, apiKey, minIntervalMs, clock)]];
    }),
  );
  const clientOf = (id: string) => {
    const { provider, model } = splitModelId(id);
    const client = clients.get(provider);
    if (!client) throw new Error(`The provider of ${id} has no API key`);
    return { client, model };
  };

  return {
    async waitForTurn(id, delayMs) {
      await clientOf(id).client.waitForTurn(delayMs);
    },
    async complete(request) {
      const { client, model } = clientOf(request.model);
      return client.complete({ ...request, model });
    },
  };
}

/** Google puts the error object into an array. The SDK would then show the array as JSON. */
class ProviderApi extends OpenAI {
  protected override makeStatusError(
    status: number,
    body: object,
    message: string | undefined,
    headers: Headers,
  ): APIError {
    return super.makeStatusError(status, Array.isArray(body) ? body[0] : body, message, headers);
  }
}

function createProviderClient(
  { baseUrl }: Provider,
  apiKey: string,
  minIntervalMs: number,
  clock: Clock,
) {
  const api = new ProviderApi({
    apiKey,
    baseURL: baseUrl,
    // The fallback chain decides about the next try, so the SDK must not retry.
    maxRetries: 0,
    // The SDK reads these values from OPENAI_* variables. They must not go to a provider.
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

    async complete({ model, messages, signal }: LlmRequest): Promise<LlmResponse> {
      const completion = await api.chat.completions
        .create({ model, messages }, { signal })
        .catch((error: unknown) => {
          const { message: text, error: body } = error as Partial<APIError>;
          const message = describeError(text ?? "Unknown error", body, apiKey);
          // The original error can hold the key, so it is not the cause of the new one.
          if (!(error instanceof RateLimitError)) throw new Error(message);
          const delay = parseRetryAfter(error.headers.get("retry-after"), clock.now());
          throw new RateLimitedError(message, delay);
        });
      const text = completion.choices?.[0]?.message?.content;
      if (!text) {
        // A provider can answer 200 with an error object and no choices.
        const { error } = completion as { error?: { message?: string } };
        throw new Error(
          describeError(error?.message ?? "The model returned no text", error, apiKey),
        );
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
 * database and the desk, so it is one line with a limit. It can repeat the key of the request.
 */
function describeError(message: string, body: unknown, apiKey: string): string {
  const { metadata } = (body ?? {}) as {
    metadata?: { provider_name?: unknown; raw?: unknown } | null;
  };
  const reason = [metadata?.provider_name, metadata?.raw]
    .filter((part) => typeof part === "string" && part.trim() !== "")
    .join(": ");
  const text = reason === "" ? message : `${message} (${reason})`;
  // \p{C} also has the control characters that can change the terminal.
  const line = text
    .replaceAll(apiKey, "[API key]")
    .replace(/[\s\p{C}]+/gu, " ")
    .trim();
  return line.length > MAX_ERROR_LENGTH ? `${line.slice(0, MAX_ERROR_LENGTH)}…` : line;
}

/** The header holds seconds or a date. Without a valid header, only the interval applies. */
function parseRetryAfter(header: string | null, now: number): number {
  if (header === null) return 0;
  const seconds = Number(header);
  const delay = Number.isNaN(seconds) ? Date.parse(header) - now : seconds * 1000;
  return Number.isNaN(delay) ? 0 : Math.min(Math.max(delay, 0), MAX_RETRY_AFTER_MS);
}
