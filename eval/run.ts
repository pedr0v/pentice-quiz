import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "../src/config.ts";
import { createLlmClient, type LlmClient } from "../src/llm/client.ts";
import { type Langfuse, startLangfuse } from "../src/observability/langfuse.ts";
import { langfuseRunner, type Runner, runLocally } from "./experiment.ts";
import { countDisagreements, createConfirm, parseConfirm } from "./confirm.ts";
import { gateFailures, gateWarnings } from "./gate.ts";
import { formatLabels } from "./label-report.ts";
import { formatReports } from "./model-table.ts";
import { evaluatePipeline, formatPipeline, type PipelineReport } from "./pipeline-experiment.ts";
import { evaluateModel, type EvalInput, type ModelReport } from "./report.ts";
import { createReview, type LabeledEntry, parseReview, type ReviewIndex } from "./review.ts";
import { verifierSets } from "./verifier-experiment.ts";
import { currentCommit, promptHash } from "./version.ts";

// The tests write to another folder.
const RESULTS_FOLDER = process.env.EVAL_RESULTS_FOLDER ?? join(import.meta.dirname, "results");
const REVIEW_END = ".review.txt";
const CONFIRM_END = ".confirm.txt";

/** Measures each model of the list. The gate can make the result an error. */
async function measureModels(
  client: LlmClient,
  config: Config,
  langfuse: Langfuse | null,
  { gate, ...options }: Pick<EvalInput, "repeat" | "only" | "cases"> & { gate: boolean },
): Promise<void> {
  const date = new Date().toISOString();
  const version = measuredVersion();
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
        ...options,
        run: runnerFor(langfuse, model, { generatorModel: model, verifierModel: model }),
      });
      reports.push(report);
      // Each file is written immediately, so a stop keeps the finished models.
      files.push(
        writeResult(
          `${fileTime(date)}-${names[index]}.json`,
          toJson({ date, ...version, ...report }),
        ),
      );
      // The limit of the account is the same for the next model.
      if (report.stopReason !== null) break;
    }
  } finally {
    // After an error, the table still shows the finished models.
    if (reports.length > 0) console.log(`\nLive eval, ${date}\n\n${formatReports(reports)}`);
  }
  for (const { model, generator } of reports) {
    if (generator?.errors[0]) console.log(`\nFirst error of ${model}: ${generator.errors[0]}`);
  }

  const stopReason = reports.at(-1)?.stopReason ?? null;
  if (stopReason !== null) throw new Error(stopMessage(stopReason, files));
  if (!gate) return;
  const warnings = reports.flatMap((report) => gateWarnings(report, config.evalLimits));
  if (warnings.length > 0) {
    console.log(
      `\nWARNING: a rate is outside its limit. The worst run decides.\n${warnings.join("\n")}`,
    );
  }
  const failures = reports.flatMap(gateFailures);
  if (failures.length > 0) throw new Error(`\nThe gate failed.\n${failures.join("\n")}`);
  console.log(`\nThe gate passed. Warnings: ${warnings.length}`);
}

/** Measures the complete production path with both model lists. A person labels its questions. */
async function measurePipeline(
  client: LlmClient,
  config: Config,
  langfuse: Langfuse | null,
): Promise<void> {
  const date = new Date().toISOString();
  const version = measuredVersion();
  const { generatorModels, verifierModels } = config;
  const lists = {
    generatorModels: generatorModels.join(","),
    verifierModels: verifierModels.join(","),
  };
  const title = `Pipeline, ${date}. Generator: ${lists.generatorModels}. Verifier: ${lists.verifierModels}`;
  // Langfuse drops a name with more than 200 characters. The metadata also has the provider.
  const shortNames = (models: readonly string[]) =>
    models.map((model) => model.replace(/:free$/, "").replace(/^.*[:/]/, "")).join(",");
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
  const resultFile = writeResult(
    `${name}.json`,
    toJson({ date, ...version, ...report, review: review.index }),
  );
  const reviewFile = writeResult(`${name}${REVIEW_END}`, review.text);
  // A person who knows how many questions the verifier rejected is not a blind judge.
  console.log(`\n${title}\n\nQuestions to label: ${entries.length}`);
  if (report.partial) console.log(`PARTIAL: ${report.partial}`);
  console.log(`\nAnswer each question in ${reviewFile}. Then run:`);
  console.log(`npm run eval -- --labels ${reviewFile}`);
  const files = [resultFile, reviewFile];
  if (report.stopReason !== null) throw new Error(stopMessage(report.stopReason, files));
  if (report.partial) {
    throw new Error(
      `\nThe pipeline run is partial. The eval wrote these files:\n${files.join("\n")}`,
    );
  }
}

/** The eval reads it at the start, because a person can change the code during a run. */
const measuredVersion = () => ({ commit: currentCommit(), promptHash: promptHash() });

const stopMessage = (reason: string, files: string[]) =>
  `\nThe eval stopped. ${reason}\nThe eval wrote these files:\n${files.join("\n")}`;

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
  const result = readFile(resultFile, "result file of this review");
  const { review, ...report } = JSON.parse(result) as PipelineReport & { review?: ReviewIndex };
  if (!review) throw new Error(`${resultFile} is not the result of a pipeline run.`);
  const labeled = parseReview(text, review);
  const confirmFile = `${name}${CONFIRM_END}`;
  const confirmed = confirmLabels(confirmFile, review, labeled);
  if (confirmed === null) {
    // The second step is blind too, so no table shows a verdict before it.
    console.log(
      `NOT CONFIRMED: ${countDisagreements(labeled)} of ${labeled.length} entries have an answer ` +
        `that is not the stored answer. Fill ${confirmFile}, and run the same command again.`,
    );
    return;
  }
  console.log(formatLabels(review, confirmed.entries, confirmed.changed));
  console.log(`\n${formatPipeline(report)}`);
  if (report.errors[0]) console.log(`\nFirst error: ${report.errors[0]}`);
}

/**
 * Reads the second file. It returns null if the person did not write in it. The function writes a
 * missing file, but it never replaces one.
 */
function confirmLabels(
  file: string,
  review: ReviewIndex,
  labeled: LabeledEntry[],
): { entries: LabeledEntry[]; changed: number } | null {
  const emptyFile = createConfirm(review, labeled);
  const text = existsSync(file) ? readFile(file, "confirm file") : null;
  // Only the exact empty file has no work of the person. The parser names each problem of another one.
  if (text !== null && text !== emptyFile) {
    try {
      return parseConfirm(text, labeled);
    } catch (error) {
      const { message } = error as Error;
      const help =
        "Correct it. If you changed the review file, undo the change, or delete the confirm file to " +
        "start the second step again.";
      throw new Error(`${file} has a problem. ${help}\n${message}`, { cause: error });
    }
  }
  if (countDisagreements(labeled) === 0) return { entries: labeled, changed: 0 };
  if (text === null) writeFileSync(file, emptyFile);
  return null;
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
  if (config.apiKeys.size === 0) {
    throw new Error(
      "The live eval calls real models. Set an API key in .env, as .env.example shows.",
    );
  }
  const client = createLlmClient({
    apiKeys: config.apiKeys,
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

/** A model without a key is not in the result, so the person must see it. */
function reportSkipped({ skippedModels }: Config, gate: boolean): void {
  const lines = skippedModels.map(
    ({ model, missing }) => `Left out: ${model}. ${missing} is empty.`,
  );
  if (lines.length === 0) return;
  // The gate must not pass for a model that the eval did not measure.
  if (gate) throw new Error(`The gate needs the key of each model.\n${lines.join("\n")}`);
  console.log(lines.join("\n"));
}

function readRepeat(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`--repeat needs a whole number of 1 or more, not "${value}".`);
  }
  return Number(value);
}

/** Returns undefined if the command does not have the option. */
function readChoice<Choice extends string>(
  name: string,
  value: string | undefined,
  choices: readonly Choice[],
): Choice | undefined {
  if (value === undefined) return undefined;
  const choice = choices.find((item) => item === value);
  if (!choice) throw new Error(`--${name} needs ${choices.join(" or ")}, not "${value}".`);
  return choice;
}

/*
 * npm run eval -- [--only generator|verifier] [--set pairs] [--repeat <n>] [--gate] [<model> ...]
 * npm run eval -- --pipeline [--verifier <model>,<model>] [<model> ...]
 * npm run eval -- --labels <file>
 * A model is <provider>:<model>. The models of the command replace LLM_MODELS, and --verifier replaces VERIFIER_MODELS.
 */
function readArguments() {
  const { values, positionals } = parseArgs({
    options: {
      gate: { type: "boolean", default: false },
      only: { type: "string" },
      set: { type: "string" },
      repeat: { type: "string" },
      pipeline: { type: "boolean", default: false },
      verifier: { type: "string" },
      labels: { type: "string" },
    },
    allowPositionals: true,
  });
  const { gate, repeat, pipeline, verifier, labels } = values;
  const only = readChoice("only", values.only, ["generator", "verifier"]);
  const set = readChoice("set", values.set, ["pairs"]);
  // An option without an effect would give a result that the person did not ask for.
  const hasOther =
    gate ||
    pipeline ||
    [only, set, repeat, verifier, positionals[0]].some((value) => value !== undefined);
  if (labels !== undefined && hasOther) {
    throw new Error("--labels needs one file and permits no other argument.");
  }
  if (pipeline && only !== undefined) {
    throw new Error("--only selects an experiment of one model. It does not work with --pipeline.");
  }
  const forVerifier = [gate && "--gate", set && "--set", repeat !== undefined && "--repeat"];
  const withoutVerifier = pipeline ? "--pipeline" : only === "generator" && "--only generator";
  const useless = forVerifier.find((option) => option);
  if (withoutVerifier && useless) {
    throw new Error(
      `${useless} is for the verifier experiment. It does not work with ${withoutVerifier}.`,
    );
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
    only,
    cases: verifierSets[set ?? "complete"],
    repeat: readRepeat(repeat ?? "3"),
    pipeline,
    verifier,
    labels,
    models: positionals,
  };
}

let langfuse: Langfuse | null = null;
try {
  const { pipeline, verifier, labels, models, ...options } = readArguments();
  if (labels !== undefined) {
    reportLabels(labels);
  } else {
    const config = loadConfig({
      ...process.env,
      ...(models.length > 0 ? { LLM_MODELS: models.join(",") } : {}),
      ...(verifier === undefined ? {} : { VERIFIER_MODELS: verifier }),
    });
    reportSkipped(config, options.gate);
    langfuse = startLangfuse(config.langfuse);
    console.log(langfuse ? "Langfuse records this eval." : "Langfuse is off: a key is empty.");
    await withCallCount(config, (client) =>
      pipeline
        ? measurePipeline(client, config, langfuse)
        : measureModels(client, config, langfuse, options),
    );
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await langfuse?.stop();
}
