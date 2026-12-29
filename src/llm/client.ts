import OpenAI from "openai";

export type LlmMessage = { role: "system" | "user" | "assistant"; content: string };

export type LlmRequest = { model: string; messages: LlmMessage[]; signal: AbortSignal };

export type LlmResponse = { text: string; promptTokens: number; completionTokens: number };

/** The tests replace this interface with a fake. */
export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmResponse>;
}

export function createOpenRouterClient(apiKey: string): LlmClient {
  const openai = new OpenAI({
    apiKey,
    baseURL: "https://openrouter.ai/api/v1",
    // The fallback chain decides about the next try, so the SDK must not retry.
    maxRetries: 0,
    // The SDK reads these values from OPENAI_* variables. They must not go to OpenRouter.
    organization: null,
    project: null,
  });

  return {
    async complete({ model, messages, signal }) {
      const completion = await openai.chat.completions.create({ model, messages }, { signal });
      const text = completion.choices?.[0]?.message?.content;
      if (!text) {
        // OpenRouter can answer 200 with an error object and no choices.
        const { error } = completion as { error?: { message?: string } };
        throw new Error(error?.message ?? "The model returned no text");
      }
      return {
        text,
        promptTokens: completion.usage?.prompt_tokens ?? 0,
        completionTokens: completion.usage?.completion_tokens ?? 0,
      };
    },
  };
}
