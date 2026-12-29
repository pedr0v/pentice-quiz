import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { createOpenRouterClient } from "../src/llm/client.ts";
import { evaluateModel, formatReports, type ModelReport } from "./report.ts";

const RESULTS_FOLDER = new URL("./results/", import.meta.url);
// OpenRouter accepts 20 requests per minute on free models.
const PAUSE_MS = 3000;

/** npm run eval [-- <model> ...]. Without a model, it measures each model of LLM_MODELS. */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  if (config.openRouterApiKey === undefined) {
    throw new Error(
      "The live eval calls real models. Set OPENROUTER_API_KEY and LLM_MODELS in .env.",
    );
  }
  const requested = process.argv.slice(2);
  const models = requested.length > 0 ? requested : config.generatorModels;
  const client = createOpenRouterClient(config.openRouterApiKey);
  const date = new Date().toISOString().slice(0, 10);
  const reports: ModelReport[] = [];

  mkdirSync(RESULTS_FOLDER, { recursive: true });
  for (const model of models) {
    console.log(`Measuring ${model}. This takes some minutes.`);
    const report = await evaluateModel({
      client,
      model,
      timeoutMs: config.llmTimeoutMs,
      pauseMs: PAUSE_MS,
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
}

try {
  await main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
