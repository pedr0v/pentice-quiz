import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { type Config, loadConfig } from "../src/config.ts";
import { createLlmClient, type LlmClient } from "../src/llm/client.ts";
import { type Langfuse, startLangfuse } from "../src/observability/langfuse.ts";
import {
  audiencePromptHash,
  type AudienceReport,
  evaluateAudiences,
  formatAudiences,
} from "./audience-experiment.ts";
import { langfuseRunner, type Runner, runLocally } from "./experiment.ts";
import { countDisagreements, createConfirm } from "./confirm.ts";
import { gateFailures, gateWarnings } from "./gate.ts";
import { readConfirm, readLabeledRuns, readReview, REVIEW_END } from "./label-files.ts";
import { formatLabels } from "./label-report.ts";
import { formatReports } from "./model-table.ts";
import { evaluatePipeline, formatPipeline } from "./pipeline-experiment.ts";
import { evaluateReplay, formatReplay } from "./replay-experiment.ts";
import { evaluateModel, type EvalInput, type ModelReport } from "./report.ts";
import { createReview } from "./review.ts";
import { verifierSets } from "./verifier-experiment.ts";
import { currentCommit, promptHash } from "./version.ts";

// The tests write to another folder.
const COMMITTED_RESULTS = join(import.meta.dirname, "results");
const RESULTS_FOLDER = process.env.EVAL_RESULTS_FOLDER ?? COMMITTED_RESULTS;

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
  const names = resultNames(config.generatorModels);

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

/** Measures the audience suggestions of each model of the verifier list, as the app uses them. */
async function measureAudiences(
  client: LlmClient,
  config: Config,
  langfuse: Langfuse | null,
): Promise<void> {
  const date = new Date().toISOString();
  const version = { ...measuredVersion(), audiencePromptHash: audiencePromptHash() };
  const reports: AudienceReport[] = [];
  const files: string[] = [];
  const names = resultNames(config.verifierModels);
  try {
    for (const [index, model] of config.verifierModels.entries()) {
      console.log(`Measuring the audience suggestions of ${model}. This takes some minutes.`);
      const report = await evaluateAudiences({
        client,
        model,
        timeoutMs: config.llmTimeoutMs,
        run: runnerFor(langfuse, model, {
          verifierModel: model,
          audiencePromptHash: version.audiencePromptHash,
        }),
      });
      reports.push(report);
      files.push(
        writeResult(
          `${fileTime(date)}-${names[index]}-audiences.json`,
          toJson({ date, ...version, ...report }),
        ),
      );
      if (report.stopReason !== null) break;
    }
  } finally {
    if (reports.length > 0) console.log(`\nAudiences, ${date}\n\n${formatAudiences(reports)}`);
  }
  const stopReason = reports.at(-1)?.stopReason ?? null;
  if (stopReason !== null) throw new Error(stopMessage(stopReason, files));
  const silent = reports.filter(({ hasSuggestion }) => !hasSuggestion).map(({ model }) => model);
  if (silent.length > 0) throw new Error(`\nNo suggestion came from: ${silent.join(", ")}`);
}

/** Sends the labeled questions of the pipeline runs again to one model as the verifier. */
async function replayLabels(
  client: LlmClient,
  config: Config,
  langfuse: Langfuse | null,
  repeat: number,
): Promise<void> {
  const [model] = config.generatorModels;
  if (model === undefined) throw new Error("--replay needs a model whose provider has a key.");
  const date = new Date().toISOString();
  const version = measuredVersion();
  const { runs, leftOut } = readLabeledRuns(COMMITTED_RESULTS);
  for (const line of leftOut) console.log(`Left out: ${line}.`);
  console.log(`Replaying the labeled questions with ${model}. This takes some minutes.`);
  const report = await evaluateReplay({
    client,
    model,
    timeoutMs: config.verifierTimeoutMs,
    repeat,
    runs,
    run: runnerFor(langfuse, model, { verifierModel: model }),
  });
  const file = writeResult(
    `${fileTime(date)}-${fileName(model)}-replay.json`,
    toJson({ date, ...version, ...report }),
  );
  console.log(`\nReplay, ${date}. Verifier: ${model}\n\n${formatReplay(report)}`);
  if (report.stopReason !== null) throw new Error(stopMessage(report.stopReason, [file]));
  const verdicts = report.runs.flatMap((finished) => finished.verdicts);
  if (verdicts.every(({ verdict }) => verdict === "no answer")) {
    throw new Error(`\nThe model answered no question. ${verdicts[0]?.reason ?? ""}`);
  }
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

const fileName = (model: string) => model.replace(/[^\w.-]+/g, "-");

/** The file name of each model. Two models with one name would write one file. */
function resultNames(models: readonly string[]): string[] {
  const names = models.map(fileName);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new Error(`Two models have the result file ${repeated}.json. Name each model one time.`);
  }
  return names;
}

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
  const { review, report, labeled, confirmFile } = readReview(file);
  const confirmed = readConfirm(confirmFile, review, labeled);
  if (confirmed === null) {
    // This command writes a missing file, but it never replaces one.
    if (!existsSync(confirmFile)) writeFileSync(confirmFile, createConfirm(review, labeled));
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
 * npm run eval -- --replay [--repeat <n>] <model>
 * npm run eval -- --audiences [<model> ...]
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
      replay: { type: "boolean", default: false },
      audiences: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const { gate, repeat, pipeline, verifier, labels, replay, audiences } = values;
  const only = readChoice("only", values.only, ["generator", "verifier"]);
  const set = readChoice("set", values.set, ["pairs"]);
  // An option without an effect would give a result that the person did not ask for.
  const hasOther =
    gate ||
    pipeline ||
    replay ||
    audiences ||
    [only, set, repeat, verifier, positionals[0]].some((value) => value !== undefined);
  if (labels !== undefined && hasOther) {
    throw new Error("--labels needs one file and permits no other argument.");
  }
  const hasOption =
    gate ||
    pipeline ||
    replay ||
    [only, set, repeat, verifier].some((value) => value !== undefined);
  if (audiences && hasOption) {
    throw new Error("--audiences permits no other option, only the names of the models.");
  }
  if (replay) {
    const isAlone =
      !gate && !pipeline && [only, set, verifier].every((value) => value === undefined);
    // LLM_MODELS is a list with commas, but a second model would have no effect here.
    if (!isAlone || positionals.length !== 1 || positionals[0]!.includes(",")) {
      throw new Error("--replay needs one model and permits only the option --repeat.");
    }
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
    repeat: readRepeat(repeat ?? (replay ? "1" : "3")),
    pipeline,
    verifier,
    labels,
    replay,
    audiences,
    models: positionals,
  };
}

let langfuse: Langfuse | null = null;
try {
  const { pipeline, verifier, labels, replay, audiences, models, ...options } = readArguments();
  if (labels !== undefined) {
    reportLabels(labels);
  } else {
    const config = loadConfig({
      ...process.env,
      ...(models.length > 0 ? { LLM_MODELS: models.join(",") } : {}),
      ...(verifier === undefined ? {} : { VERIFIER_MODELS: verifier }),
      ...(audiences && models.length > 0 ? { VERIFIER_MODELS: models.join(",") } : {}),
    });
    reportSkipped(config, options.gate);
    langfuse = startLangfuse(config.langfuse);
    console.log(langfuse ? "Langfuse records this eval." : "Langfuse is off: a key is empty.");
    await withCallCount(config, (client) => {
      if (audiences) return measureAudiences(client, config, langfuse);
      if (replay) return replayLabels(client, config, langfuse, options.repeat);
      if (pipeline) return measurePipeline(client, config, langfuse);
      return measureModels(client, config, langfuse, options);
    });
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await langfuse?.stop();
}
