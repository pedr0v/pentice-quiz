import { LangfuseClient } from "@langfuse/client";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import type { LangfuseSpan } from "@langfuse/tracing";
import { NodeSDK } from "@opentelemetry/sdk-node";
import type { Config } from "../config.ts";
import type { Gate } from "../domain/gates.ts";
import type { Verdict } from "../generation/verify.ts";

// The process must also stop if Langfuse does not answer.
const STOP_LIMIT_MS = 5_000;

export type Langfuse = {
  client: LangfuseClient;
  /** Sends the last traces and scores. It never throws. */
  stop: () => Promise<void>;
};

/**
 * Starts the export of traces and scores. Returns null without keys. The tracing functions of
 * `@langfuse/tracing` do nothing before this call, so the other code needs no condition.
 */
export function startLangfuse(
  keys: Config["langfuse"],
  stopLimitMs = STOP_LIMIT_MS,
): Langfuse | null {
  if (keys === null) return null;
  const sdk = new NodeSDK({
    serviceName: "pentice-quiz",
    // The house rules and the prompts are text. The processor must not look for media in them.
    spanProcessors: [new LangfuseSpanProcessor({ ...keys, mediaUploadEnabled: false })],
    // The default detectors send the user name, the host name and the command line.
    autoDetectResources: false,
    // Without these empty lists, the SDK can also export logs and metrics.
    logRecordProcessors: [],
    metricReaders: [],
  });
  sdk.start();
  const client = new LangfuseClient(keys);
  return {
    client,
    async stop() {
      // The first flush can wait for a request that is already open. That request does not hold
      // the scores that came later, so the shutdown must send them.
      const sendScores = client.flush().then(() => client.shutdown());
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, stopLimitMs);
      });
      await Promise.race([Promise.allSettled([sendScores, sdk.shutdown()]), limit]);
      clearTimeout(timer);
    },
  };
}

/** The result of one candidate after all gates. */
export type GateResult = { gate: Gate | "accepted"; reason: string | null; candidate: unknown };

/** One score per candidate, on the span of its batch. */
export function scoreCandidates(
  langfuse: LangfuseClient | null,
  batch: LangfuseSpan,
  results: readonly GateResult[],
): void {
  for (const [index, { gate, reason }] of results.entries()) {
    langfuse?.score.observation(batch, {
      id: `${batch.id}-gate-${index}`,
      name: "gate",
      value: gate,
      dataType: "CATEGORICAL",
      ...(reason === null ? {} : { comment: reason }),
    });
  }
}

/** The scores of a run show a change over time, for example a new model behind the same ID. */
export function scoreRun(
  langfuse: LangfuseClient | null,
  run: LangfuseSpan,
  totals: {
    accepted: number;
    rejected: number;
    seeded: number;
    verdicts: readonly Verdict["status"][];
  },
): void {
  const score = (name: string, value: number, dataType: "NUMERIC" | "BOOLEAN") =>
    // The ID is the idempotency key: the same score replaces the old one.
    langfuse?.score.trace(run, { id: `${run.traceId}-${name}`, name, value, dataType });

  const candidates = totals.accepted + totals.rejected;
  if (candidates > 0) score("acceptance_rate", totals.accepted / candidates, "NUMERIC");
  const answered = totals.verdicts.filter((status) => status !== "unavailable");
  const disagreements = answered.filter((status) => status === "disagrees");
  if (answered.length > 0) {
    score("verifier_disagreement_rate", disagreements.length / answered.length, "NUMERIC");
  }
  score("used_seed", totals.seeded > 0 ? 1 : 0, "BOOLEAN");
}
