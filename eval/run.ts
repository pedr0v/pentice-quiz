import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "../src/config.ts";
import { createOpenRouterClient, type LlmClient } from "../src/llm/client.ts";
import { type Langfuse, startLangfuse } from "../src/observability/langfuse.ts";
import { langfuseRunner, type Runner, runLocally, STOP_REASON } from "./experiment.ts";
import { countDisagreements, createConfirm, hasConfirmations, parseConfirm } from "./confirm.ts";
import { type Confirmation, formatLabels } from "./label-report.ts";
import { evaluatePipeline, formatPipeline } from "./pipeline-experiment.ts";
import {
  evaluateModel,
  formatReports,
  gateFailures,
  type GateLimits,
  type ModelReport,
} from "./report.ts";
import { createReview, type LabeledEntry, parseReview, type ReviewIndex } from "./review.ts";
import { currentCommit, promptHash } from "./version.ts";

// The tests write to another folder.
const RESULTS_FOLDER = process.env.EVAL_RESULTS_FOLDER ?? join(import.meta.dirname, "results");
const REVIEW_END = ".review.txt";
const CONFIRM_END = ".confirm.txt";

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
  const files: string[] = [];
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
        verifierTimeoutMs: config.verifierTimeoutMs,
        repeat,
        run: runnerFor(langfuse, model, { generatorModel: model, verifierModel: model }),
      });
      reports.push(report);
      // Each file is written immediately, so a stop keeps the finished models.
      files.push(
        writeResult(`${fileTime(date)}-${names[index]}.json`, toJson({ date, ...report })),
      );
      // The next model has the same daily limit.
      if (report.partial) break;
    }
  } finally {
    // After an error, the table still shows the finished models.
    if (reports.length > 0) console.log(`\nLive eval, ${date}\n\n${formatReports(reports)}`);
  }
  for (const { model, generator } of reports) {
    if (generator.errors[0]) console.log(`\nFirst error of ${model}: ${generator.errors[0]}`);
  }

  if (reports.some(({ partial }) => partial)) throw new Error(stopMessage(files));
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
    {
      client,
      generatorModels,
      verifierModels,
      timeoutMs: config.llmTimeoutMs,
      verifierTimeoutMs: config.verifierTimeoutMs,
    },
    runnerFor(langfuse, runName, lists),
  );
  const name = `${fileTime(date)}-pipeline`;
  const review = createReview(title, report.partial, randomUUID(), entries);
  const resultFile = writeResult(`${name}.json`, toJson({ date, ...report, review: review.index }));
  const reviewFile = writeResult(`${name}${REVIEW_END}`, review.text);
  console.log(`\n${title}\n\n${formatPipeline(report)}`);
  if (report.errors[0]) console.log(`\nFirst error: ${report.errors[0]}`);
  console.log(`\nAnswer each question in ${reviewFile}. Then run:`);
  console.log(`npm run eval -- --labels ${reviewFile}`);
  const files = [resultFile, reviewFile];
  if (report.isStopped) throw new Error(stopMessage(files));
  if (report.partial) {
    throw new Error(
      `\nThe pipeline run is partial. The eval wrote these files:\n${files.join("\n")}`,
    );
  }
}

const stopMessage = (files: string[]) =>
  `\nThe eval stopped. ${STOP_REASON}\nThe eval wrote these files:\n${files.join("\n")}`;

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

/** Returns the path from the current folder. */
function writeResult(name: string, content: string): string {
  mkdirSync(RESULTS_FOLDER, { recursive: true });
  const file = join(RESULTS_FOLDER, name);
  writeFileSync(file, content);
  return relative(process.cwd(), file);
}

/** Needs no key and calls no model. */
function reportLabels(file: string): void {
  if (!file.endsWith(REVIEW_END)) {
    throw new Error(`--labels needs a review file. Its name ends with ${REVIEW_END}.`);
  }
  const text = readFile(file, "review file");
  const name = file.slice(0, -REVIEW_END.length);
  const resultFile = `${name}.json`;
  const { review } = JSON.parse(readFile(resultFile, "result file of this review")) as {
    review?: ReviewIndex;
  };
  if (!review) throw new Error(`${resultFile} is not the result of a pipeline run.`);
  const labeled = parseReview(text, review);
  const { entries, confirmation } = confirmLabels(`${name}${CONFIRM_END}`, review, labeled);
  console.log(formatLabels(review, entries, confirmation));
}

/** Writes the second file, or reads it if the person filled it. */
function confirmLabels(
  file: string,
  review: ReviewIndex,
  labeled: LabeledEntry[],
): { entries: LabeledEntry[]; confirmation: Confirmation } {
  const text = existsSync(file) ? readFile(file, "confirm file") : "";
  if (hasConfirmations(text)) {
    try {
      const { entries, changed } = parseConfirm(text, labeled);
      return { entries, confirmation: { state: "done", changed } };
    } catch (error) {
      const { message } = error as Error;
      const help = "Correct it, or delete it to start the second step again.";
      throw new Error(`${file} has a problem. ${help}\n${message}`, { cause: error });
    }
  }
  if (countDisagreements(labeled) === 0) {
    return { entries: labeled, confirmation: { state: "done", changed: 0 } };
  }
  // An empty file has no work of the person, so a changed review file can replace it.
  writeFileSync(file, createConfirm(review, labeled));
  return { entries: labeled, confirmation: { state: "open", file } };
}

function readFile(file: string, name: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const { message } = error as Error;
    throw new Error(`The eval cannot read the ${name}. ${message}`, { cause: error });
  }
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
