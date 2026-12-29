import { context, trace } from "@opentelemetry/api";
import { gunzipSync } from "node:zlib";
import { onTestFinished } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { startLangfuse } from "../../src/observability/langfuse.ts";
import { startServer } from "./source-server.ts";

type Attribute = { key: string; value: Record<string, unknown> };
type OtlpSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: Attribute[];
};
type OtlpBody = { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };

export type Score = {
  id: string;
  traceId?: string;
  observationId?: string;
  datasetRunId?: string;
  name: string;
  value: number | string;
  dataType?: string;
  comment?: string;
};

/** A local server that receives the data of the real Langfuse SDK. */
export async function startLangfuseServer(status = 200) {
  const requests: { path: string; body: string }[] = [];
  const url = await startServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      const isZip = request.headers["content-encoding"] === "gzip";
      requests.push({ path: request.url!, body: (isZip ? gunzipSync(raw) : raw).toString() });
      response.writeHead(status, { "content-type": "application/json" });
      response.end("{}");
    });
  });

  const spans = () =>
    requests
      .filter(({ path }) => path.endsWith("/otel/v1/traces"))
      .flatMap(({ body }) => (JSON.parse(body) as OtlpBody).resourceSpans)
      .flatMap(({ scopeSpans }) => scopeSpans.flatMap((scope) => scope.spans))
      .map(({ attributes, ...span }) => ({
        ...span,
        attributes: Object.fromEntries(
          attributes.map(({ key, value }) => {
            const [content] = Object.values(value);
            // The SDK sends each metadata value as JSON.
            return [key, key.includes(".metadata.") ? JSON.parse(String(content)) : content];
          }),
        ),
      }));
  const scores = () =>
    requests
      .filter(({ path }) => path.includes("/scores"))
      .flatMap(({ body }) => JSON.parse(body) as Score[]);

  return { url, requests, spans, scores };
}

/** Starts the real SDK for one test. OpenTelemetry keeps global state, so the test clears it. */
export function langfuseFor(baseUrl: string, stopLimitMs?: number) {
  const { langfuse: keys } = loadConfig({
    LANGFUSE_PUBLIC_KEY: "pk-test",
    LANGFUSE_SECRET_KEY: "sk-test",
    LANGFUSE_BASE_URL: baseUrl,
  });
  const langfuse = startLangfuse(keys, stopLimitMs)!;
  onTestFinished(async () => {
    await langfuse.stop();
    trace.disable();
    context.disable();
  });
  return langfuse;
}
