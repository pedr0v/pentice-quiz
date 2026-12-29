import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "../src/config.ts";
import { createOpenRouterClient, type LlmClient } from "../src/llm/client.ts";
import { type Langfuse, startLangfuse } from "../src/observability/langfuse.ts";
import { langfuseRunner, type Runner, runLocally } from "./experiment.ts";
import { evaluatePipeline, formatPipeline } from "./pipeline-experiment.ts";
import {
  evaluateModel,
  formatReports,
  gateFailures,
  type GateLimits,
  type ModelReport,
} from "./report.ts";
import { formatLabels, formatReview, parseReview } from "./review.ts";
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
  const reports: ModelReport[] = [];
  const names = config.generatorModels.map((model) => model.replace(/[^\w.-]+/g, "-"));
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new Error(`Two models have the result file ${repeated}.json. Name each model one time.`);
  }

  try {
    for (const [index, model] of config.generatorModels.entries()) {
      console.log(`Measuring ${model}. This takes some minutes.`);
      const report = await evaluateModel({
        client,
        model,
        timeoutMs: config.llmTimeoutMs,
        repeat,
        run: runnerFor(langfuse, model, { generatorModel: model, verifierModel: model }),
      });
      reports.push(report);
      // Each file is written immediately, so a stop keeps the finished models.
      writeResult(`${fileTime(date)}-${names[index]}.json`, toJson({ date, ...report }));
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

/** Measures the complete production path with both model lists. A person labels its questions. */
async function measurePipeline(
  client: LlmClient,
  config: Config,
  langfuse: Langfuse | null,
): Promise<void> {
  const date = new Date().toISOString();
  const { generatorModels, verifierModels } = config;
  const lists = {
    generatorModels: generatorModels.join(","),
    verifierModels: verifierModels.join(","),
  };
  const title = `Pipeline, ${date}. Generator: ${lists.generatorModels}. Verifier: ${lists.verifierModels}`;
  // Langfuse drops a name with more than 200 characters.
  const shortNames = (models: readonly string[]) =>
    models.map((model) => model.replace(/^.*\/|:free$/g, "")).join(",");
  const runName = `${shortNames(generatorModels)} > ${shortNames(verifierModels)}`;

  console.log("Measuring the pipeline. This takes some minutes.");
  const { report, entries } = await evaluatePipeline(
    { client, generatorModels, verifierModels, timeoutMs: config.llmTimeoutMs },
    runnerFor(langfuse, runName, lists),
  );
  const file = `${fileTime(date)}-pipeline`;
  writeResult(`${file}.json`, toJson({ date, ...report }));
  writeResult(`${file}.review.txt`, formatReview(title, entries));
  console.log(`\n${title}\n\n${formatPipeline(report)}`);
  if (report.errors[0]) console.log(`\nFirst error: ${report.errors[0]}`);
  console.log(`\nWrite a label for each question in eval/results/${file}.review.txt. Then run:`);
  console.log(`npm run eval -- --labels eval/results/${file}.review.txt`);
}

function runnerFor(
  langfuse: Langfuse | null,
  name: string,
  models: Record<string, string>,
): Runner {
  if (langfuse === null) return runLocally;
  const metadata = { ...models, promptHash: promptHash() };
  return langfuseRunner(langfuse.client, { runName: `${name} @ ${currentCommit()}`, metadata });
}

/** The name has the time, so a second run on the same day does not replace the first result. */
const fileTime = (date: string) => date.slice(0, 19).replaceAll(":", "-");

const toJson = (result: unknown) => `${JSON.stringify(result, null, 2)}\n`;

function writeResult(file: string, content: string): void {
  mkdirSync(RESULTS_FOLDER, { recursive: true });
  writeFileSync(new URL(file, RESULTS_FOLDER), content);
}

/** Needs no key and calls no model. */
function reportLabels(file: string): void {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const { message } = error as Error;
    throw new Error(`The eval cannot read the review file. ${message}`, { cause: error });
  }
  console.log(formatLabels(parseReview(text)));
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

/*
 * npm run eval -- [--gate] [--repeat <n>] [<model> ...]
 * npm run eval -- --pipeline [--verifier <model>,<model>] [<model> ...]
 * npm run eval -- --labels <file>
 * The models of the command replace LLM_MODELS, and --verifier replaces VERIFIER_MODELS.
 */
function readArguments() {
  const { values, positionals } = parseArgs({
    options: {
      gate: { type: "boolean", default: false },
      repeat: { type: "string" },
      pipeline: { type: "boolean", default: false },
      verifier: { type: "string" },
      labels: { type: "string" },
    },
    allowPositionals: true,
  });
  const { gate, repeat, pipeline, verifier, labels } = values;
  // An option without an effect would give a result that the person did not ask for.
  const hasOther =
    gate || pipeline || [repeat, verifier, positionals[0]].some((value) => value !== undefined);
  if (labels !== undefined && hasOther) {
    throw new Error("--labels needs one file and permits no other argument.");
  }
  if (pipeline && gate) {
    throw new Error("--gate reads the verifier experiment. It does not work with --pipeline.");
  }
  if (pipeline && repeat !== undefined) {
    throw new Error("--repeat is for the verifier experiment. It does not work with --pipeline.");
  }
  if (!pipeline && verifier !== undefined) {
    throw new Error("--verifier needs --pipeline. Without it, each model is its own verifier.");
  }
  if (verifier?.split(",").every((model) => model.trim() === "")) {
    throw new Error(
      "--verifier needs one model or more. Without the option, the eval uses VERIFIER_MODELS.",
    );
  }
  return {
    gate,
    repeat: readRepeat(repeat ?? "3"),
    pipeline,
    verifier,
    labels,
    models: positionals,
  };
}

let langfuse: Langfuse | null = null;
try {
  const { gate, repeat, pipeline, verifier, labels, models } = readArguments();
  if (labels !== undefined) {
    reportLabels(labels);
  } else {
    const config = loadConfig({
      ...process.env,
      ...(models.length > 0 ? { LLM_MODELS: models.join(",") } : {}),
      ...(verifier === undefined ? {} : { VERIFIER_MODELS: verifier }),
    });
    langfuse = startLangfuse(config.langfuse);
    const limits = gate ? readLimits(config) : null;
    console.log(langfuse ? "Langfuse records this eval." : "Langfuse is off: a key is empty.");
    await withCallCount(config, (client) =>
      pipeline
        ? measurePipeline(client, config, langfuse)
        : measureModels(client, config, langfuse, limits, repeat),
    );
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await langfuse?.stop();
}
