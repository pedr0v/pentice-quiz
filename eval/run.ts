import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "../src/config.ts";
import { createOpenRouterClient } from "../src/llm/client.ts";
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

/**
 * npm run eval [-- [--gate] <model> ...]. Without a model, it measures each model of LLM_MODELS.
 * With --gate, the exit code is 1 if a model does not reach the limits.
 */
async function main(config: Config, langfuse: Langfuse | null): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { gate: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  if (config.openRouterApiKey === undefined) {
    throw new Error(
      "The live eval calls real models. Set OPENROUTER_API_KEY and LLM_MODELS in .env.",
    );
  }
  const limits = values.gate ? readLimits(config) : null;
  const models = positionals.length > 0 ? positionals : config.generatorModels;
  const client = createOpenRouterClient({
    apiKey: config.openRouterApiKey,
    minIntervalMs: config.llmMinIntervalMs,
  });
  const date = new Date().toISOString().slice(0, 10);
  const commit = currentCommit();
  const reports: ModelReport[] = [];

  console.log(langfuse ? "Langfuse records this eval." : "Langfuse is off: a key is empty.");
  mkdirSync(RESULTS_FOLDER, { recursive: true });
  for (const model of models) {
    console.log(`Measuring ${model}. This takes some minutes.`);
    const metadata = { generatorModel: model, verifierModel: model, promptHash: promptHash() };
    const report = await evaluateModel({
      client,
      model,
      timeoutMs: config.llmTimeoutMs,
      run: langfuse
        ? langfuseRunner(langfuse.client, { runName: `${model} @ ${commit}`, metadata })
        : runLocally,
    });
    reports.push(report);
    // Each file is written immediately, so a stop keeps the finished models.
    const file = `${date}-${model.replace(/[^\w.-]+/g, "-")}.json`;
    writeFileSync(
      new URL(file, RESULTS_FOLDER),
      `${JSON.stringify({ date, ...report }, null, 2)}\n`,
    );
  }
  console.log(`\nLive eval, ${date}\n\n${formatReports(reports)}`);
  for (const { model, generator } of reports) {
    if (generator.errors[0]) console.log(`\nFirst error of ${model}: ${generator.errors[0]}`);
  }

  if (limits === null) return;
  const failures = reports.flatMap((report) => gateFailures(report, limits));
  if (failures.length > 0) throw new Error(`\nThe gate failed.\n${failures.join("\n")}`);
  console.log("\nThe gate passed.");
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

let langfuse: Langfuse | null = null;
try {
  const config = loadConfig(process.env);
  langfuse = startLangfuse(config.langfuse);
  await main(config, langfuse);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await langfuse?.stop();
}
