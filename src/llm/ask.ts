import { startActiveObservation } from "@langfuse/tracing";
import { toLine } from "../domain/text.ts";
import { type LlmClient, type LlmMessage, RateLimitedError } from "./client.ts";
import { splitModelId } from "./providers.ts";

// The error of a parser can repeat the output, for example the name of an unknown key.
const MAX_PARSE_ERROR_LENGTH = 500;

/** One HTTP call to the LLM, for the logs, the traces and the eval. */
export type LlmCall = {
  purpose: "generate" | "verify";
  /** `<provider>:<model>` */
  model: string;
  outcome: "ok" | "invalid_output" | "error";
  error?: string;
  isTimeout?: boolean;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  /** What the parser found in the output. Only the eval counts it. */
  findings?: readonly string[];
};

export type ParseResult<T> = ({ ok: true; value: T } | { ok: false; error: string }) &
  Pick<LlmCall, "findings">;

export type AskResult<T> =
  | { ok: true; value: T; model: string; calls: LlmCall[] }
  | {
      ok: false;
      error: string;
      calls: LlmCall[];
      /**
       * No model wrote text, and at least one gave HTTP 429. The next question would only wait
       * again. A removed model or a timeout in the list does not hide the limit.
       */
      isRateLimited: boolean;
    };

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
  let hasLimitedModel = false;

  for (const [position, model] of input.models.entries()) {
    let messages = input.messages;
    for (const isRepair of [false, true]) {
      const request = { model, position, isRepair, messages };
      let answer = await callModel(input, request);
      calls.push(answer.call);
      if (answer.retryAfterMs !== undefined) {
        hasLimitedModel = true;
        answer = await callModel(input, { ...request, delayMs: answer.retryAfterMs });
        calls.push(answer.call);
      }
      const { text, parsed } = answer;
      if (text === null || parsed === null) break;
      if (parsed.ok) return { ok: true, value: parsed.value, model, calls };
      messages = [...messages, ...repairMessages(text, parsed.error)];
    }
  }

  const errors = calls.map(({ model, error }) => `${model}: ${error}`);
  const error = `No model gave a valid output. ${errors.join(" | ")}`;
  const hasText = calls.some(({ outcome }) => outcome !== "error");
  return { ok: false, error, calls, isRateLimited: hasLimitedModel && !hasText };
}

type ModelRequest = {
  model: string;
  /** The index in the fallback list. */
  position: number;
  isRepair: boolean;
  messages: LlmMessage[];
  delayMs?: number;
};

type ModelAnswer<T> = {
  /** Null if the call failed. */
  text: string | null;
  parsed: ParseResult<T> | null;
  call: LlmCall;
  retryAfterMs?: number;
};

/** The only place that calls a model. Each call is one `generation` in Langfuse. */
async function callModel<T>(input: AskInput<T>, request: ModelRequest): Promise<ModelAnswer<T>> {
  await input.client.waitForTurn(request.model, request.delayMs);
  const { provider, model } = splitModelId(request.model);
  const agent = input.purpose === "generate" ? "generator" : "verifier";
  const role = request.isRepair ? "repair" : agent;
  return startActiveObservation(
    role,
    async (generation) => {
      const answer = await complete(input, request);
      const { outcome, error, promptTokens, completionTokens } = answer.call;
      generation.update({
        // Langfuse knows a model by its name without the provider.
        model,
        input: request.messages,
        output: answer.text,
        metadata: {
          role,
          purpose: input.purpose,
          provider,
          fallbackPosition: request.position,
          outcome,
        },
        usageDetails: { input: promptTokens, output: completionTokens },
        ...(outcome === "error" ? { level: "ERROR" } : {}),
        ...(outcome === "invalid_output" ? { level: "WARNING" } : {}),
        ...(error === undefined ? {} : { statusMessage: error }),
      });
      return answer;
    },
    { asType: "generation" },
  );
}

async function complete<T>(
  { client, timeoutMs, purpose, parse }: AskInput<T>,
  { model, messages }: ModelRequest,
): Promise<ModelAnswer<T>> {
  const startedAt = performance.now();
  const latencyMs = () => Math.round(performance.now() - startedAt);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const { text, ...tokens } = await client.complete({ model, messages, signal });
    const call: LlmCall = { purpose, model, outcome: "ok", latencyMs: latencyMs(), ...tokens };
    const parsed = parse(text);
    if (parsed.findings) call.findings = parsed.findings;
    if (!parsed.ok) {
      parsed.error = toLine(parsed.error, MAX_PARSE_ERROR_LENGTH);
      Object.assign(call, { outcome: "invalid_output", error: parsed.error });
    }
    return { text, parsed, call };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const call: LlmCall = {
      purpose,
      model,
      outcome: "error",
      error: signal.aborted ? `Timeout after ${timeoutMs} ms` : message,
      isTimeout: signal.aborted,
      latencyMs: latencyMs(),
      promptTokens: 0,
      completionTokens: 0,
    };
    const failure = { text: null, parsed: null, call };
    return error instanceof RateLimitedError
      ? { ...failure, retryAfterMs: error.retryAfterMs }
      : failure;
  }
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
