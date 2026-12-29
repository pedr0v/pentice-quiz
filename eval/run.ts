import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "../src/config.ts";
import { createOpenRouterClient, type LlmClient } from "../src/llm/client.ts";
import { type Langfuse, startLangfuse } from "../src/observability/langfuse.ts";
import { langfuseRunner, runLocally } from "./experiment.ts";
import {
  evaluateModel,
  formatReports,
  gateFailures,
  type GateLimits,
  type ModelReport,
} from "./report.ts";
import { currentCommit, promptHash } from "./version.ts";

const RESULTS_FOLDER = new URL("./results/", import.meta.url);

/** Measures each model of the list. With the gate, a model below the limits is an error. */
async function measureModels(
  client: LlmClient,
  config: Config,
  langfuse: Langfuse | null,
  limits: GateLimits | null,
  repeat: number,
): Promise<void> {
  const date = new Date().toISOString();
  const commit = currentCommit();
  const reports: ModelReport[] = [];

  console.log(langfuse ? "Langfuse records this eval." : "Langfuse is off: a key is empty.");
  mkdirSync(RESULTS_FOLDER, { recursive: true });
  try {
    for (const model of config.generatorModels) {
      console.log(`Measuring ${model}. This takes some minutes.`);
      const metadata = { generatorModel: model, verifierModel: model, promptHash: promptHash() };
      const report = await evaluateModel({
        client,
        model,
        timeoutMs: config.llmTimeoutMs,
        repeat,
        run: langfuse
          ? langfuseRunner(langfuse.client, { runName: `${model} @ ${commit}`, metadata })
          : runLocally,
      });
      reports.push(report);
      // Each file is written immediately, so a stop keeps the finished models.
      const name = model.replace(/[^\w.-]+/g, "-");
      writeResult(`${fileTime(date)}-${name}.json`, { date, ...report });
    }
  } finally {
    // After a stop, the table still shows the finished models.
    if (reports.length > 0) console.log(`\nLive eval, ${date}\n\n${formatReports(reports)}`);
  }
  for (const { model, generator } of reports) {
    if (generator.errors[0]) console.log(`\nFirst error of ${model}: ${generator.errors[0]}`);
  }

  if (limits === null) return;
  const failures = reports.flatMap((report) => gateFailures(report, limits));
  if (failures.length > 0) {
    throw new Error(`\nThe gate failed. The worst run decides.\n${failures.join("\n")}`);
  }
  console.log("\nThe gate passed.");
}

/** The name has the time, so a second run on the same day does not replace the first result. */
const fileTime = (date: string) => date.slice(0, 19).replaceAll(":", "-");

function writeResult(file: string, result: unknown): void {
  writeFileSync(new URL(file, RESULTS_FOLDER), `${JSON.stringify(result, null, 2)}\n`);
}

/** Prints the number of calls also after an error, because each call counts for the daily limit. */
async function withCallCount(
  config: Config,
  measure: (client: LlmClient) => Promise<void>,
): Promise<void> {
  if (config.openRouterApiKey === undefined) {
    throw new Error("The live eval calls real models. Set OPENROUTER_API_KEY in .env.");
  }
  const client = createOpenRouterClient({
    apiKey: config.openRouterApiKey,
    minIntervalMs: config.llmMinIntervalMs,
  });
  let calls = 0;
  try {
    await measure({
      ...client,
      complete(request) {
        calls++;
        return client.complete(request);
      },
    });
  } finally {
    console.log(`\nLLM calls of this run: ${calls}`);
  }
}

/** The limits come from a measured run. A default value would be a guess. */
function readLimits({ evalLimits }: Config): GateLimits {
  const { minCatchRate, maxFalseRejection, maxUnansweredRate } = evalLimits;
  if (
    minCatchRate === undefined ||
    maxFalseRejection === undefined ||
    maxUnansweredRate === undefined
  ) {
    throw new Error(
      "--gate needs EVAL_MIN_CATCH_RATE, EVAL_MAX_FALSE_REJECTION and EVAL_MAX_UNANSWERED_RATE.",
    );
  }
  return { minCatchRate, maxFalseRejection, maxUnansweredRate };
}

function readRepeat(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`--repeat needs a whole number of 1 or more, not "${value}".`);
  }
  return Number(value);
}

// npm run eval [-- [--gate] [--repeat <n>] <model> ...]. The models of the command replace LLM_MODELS.
let langfuse: Langfuse | null = null;
try {
  const { values, positionals } = parseArgs({
    options: {
      gate: { type: "boolean", default: false },
      repeat: { type: "string", default: "3" },
    },
    allowPositionals: true,
  });
  const repeat = readRepeat(values.repeat);
  const models = positionals.length > 0 ? { LLM_MODELS: positionals.join(",") } : {};
  const config = loadConfig({ ...process.env, ...models });
  langfuse = startLangfuse(config.langfuse);
  const limits = values.gate ? readLimits(config) : null;
  await withCallCount(config, (client) => measureModels(client, config, langfuse, limits, repeat));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await langfuse?.stop();
}
