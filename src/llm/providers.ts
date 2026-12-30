/** A service with the chat API of OpenAI. */
export type Provider = {
  name: string;
  baseUrl: string;
  /** The environment variable with the API key. */
  keyVariable: string;
  /** The time between the start of two calls, if `LLM_MIN_INTERVAL_MS` is not set. */
  minIntervalMs: number;
};

/** One more provider is one more row. No other code names a provider. */
export const PROVIDERS: readonly Provider[] = [
  {
    name: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyVariable: "OPENROUTER_API_KEY",
    minIntervalMs: 3500, // Free models have a limit of 20 calls per minute.
  },
  {
    name: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    keyVariable: "GEMINI_API_KEY",
    // The free tier of gemini-3.5-flash-lite had a limit of 15 calls per minute on 2026-12-30.
    minIntervalMs: 4500,
  },
];

/**
 * Returns the entry of a model list as `<provider>:<model>`, or null if it is not valid. An
 * OpenRouter ID has a vendor, as in `google/gemma-4-31b-it:free`, so it can omit the provider. An
 * entry without a slash before the first colon must start with a provider name. Thus a typing error
 * such as `gogle:gemini-3.5-flash-lite` stops the app and does not go to OpenRouter. No model has a
 * space in its name, so a space is a typing error too.
 */
export function toModelId(entry: string): string | null {
  const hasProvider = PROVIDERS.some(({ name }) => entry.startsWith(`${name}:`));
  const id = hasProvider || !/^[^:/]+\//.test(entry) ? entry : `openrouter:${entry}`;
  const { provider, model } = splitModelId(id);
  return /^\S+$/.test(model) && PROVIDERS.some(({ name }) => name === provider) ? id : null;
}

/** Only the first colon ends the provider name. A model name can have one too. */
export function splitModelId(id: string): { provider: string; model: string } {
  const [provider] = id.split(":", 1) as [string];
  return { provider, model: id.slice(provider.length + 1) };
}
