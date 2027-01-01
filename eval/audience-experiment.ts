import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { audienceMessages } from "../src/audience-suggestions/prompt.ts";
import {
  askForAudiences,
  type BatchAnswer,
  type Reader,
  toBatches,
} from "../src/audience-suggestions/suggest.ts";
import type { LlmClient } from "../src/llm/client.ts";
import type { Audience } from "../src/rule-updates/contract.ts";
import {
  callLatency,
  type Evaluation,
  type Experiment,
  formatShare,
  type ItemResult,
  type Runner,
  runLocally,
  share,
} from "./experiment.ts";
import { ANNEX_BUILDINGS, type AnnexBuilding } from "./sets.ts";

/*
 * Each model reads the 77 rules of the annex files and suggests an audience for each one. The
 * batches, the prompt and the word check are the ones of the app.
 */

export type AudienceCase = {
  building: AnnexBuilding;
  section: string;
  text: string;
  /** The correct audience. A person decided it. */
  audience: Audience;
  /** A rule for everyone with a word of a subject. The word check cannot correct it. */
  trap?: true;
};

export const audienceSet: AudienceCase[] = JSON.parse(
  readFileSync(join(import.meta.dirname, "audiences.json"), "utf8"),
);

type LabeledRule = Omit<AudienceCase, "audience">;
type Input = { id: string; rules: LabeledRule[] };
type Output = Omit<BatchAnswer, "suggestions"> & {
  /** One value for each rule of the batch. Null means no suggestion. */
  suggestions: (Audience | null)[];
};
type Result = ItemResult<Input, Output, Audience[]>;

/** One item is one call of the app, so a batch never has the rules of two buildings. */
export const audienceBatches = ANNEX_BUILDINGS.flatMap((building) =>
  toBatches(audienceSet.filter((rule) => rule.building === building)).map((batch, index) => ({
    input: {
      id: `${building}: batch ${index + 1}`,
      rules: batch.map(({ section, text, trap }) => ({
        building,
        section,
        text,
        ...(trap ? { trap } : {}),
      })),
    },
    expectedOutput: batch.map(({ audience }) => audience),
  })),
);

export function audienceExperiment(reader: Reader): Experiment<Input, Output, Audience[]> {
  return {
    name: "audiences",
    data: audienceBatches,
    async task({ input }) {
      const rules = input.rules.map(({ section, text }, index) => ({
        ruleKey: String(index),
        section,
        text,
      }));
      const { suggestions, ...answer } = await askForAudiences(reader, rules);
      const byKey = new Map(suggestions.map(({ ruleKey, audience }) => [ruleKey, audience]));
      return { ...answer, suggestions: rules.map(({ ruleKey }) => byKey.get(ruleKey) ?? null) };
    },
    evaluators: [async (item) => measure(readingsOf({ item, output: item.output }))],
    runEvaluators: [
      async ({ itemResults }) => measure(itemResults.flatMap(readingsOf)),
      // The calls of the suggestion have the purpose "verify", so the names start with "verifier".
      callLatency("verifier"),
    ],
  };
}

/** One rule with its correct audience and the suggestion. */
export type Reading = LabeledRule & { expected: Audience; suggestion: Audience | null };

const readingsOf = ({ item, output }: Pick<Result, "item" | "output">): Reading[] =>
  item.input.rules.map((rule, index) => ({
    ...rule,
    expected: item.expectedOutput[index]!,
    suggestion: output.suggestions[index]!,
  }));

/**
 * - `missed`: the rule has a subject, and the suggestion is `everyone` or absent.
 * - `wrong`: the suggestion is a subject that is not the correct audience. If a person approves it,
 *   some guests do not get a change that affects them.
 * - `unanswered`: a rule for everyone has no suggestion.
 */
type Outcome = "correct" | "missed" | "wrong" | "unanswered";

export function outcomeOf({
  expected,
  suggestion,
}: Pick<Reading, "expected" | "suggestion">): Outcome {
  if (suggestion === expected) return "correct";
  if (suggestion !== null && suggestion !== "everyone") return "wrong";
  return expected === "everyone" ? "unanswered" : "missed";
}

const withOutcome = (readings: readonly Reading[], outcome: Outcome) =>
  readings.filter((reading) => outcomeOf(reading) === outcome);

/** The shares of one batch or of the complete run. Each one names its counts. */
function measure(readings: readonly Reading[]): Evaluation[] {
  const withSubject = readings.filter(({ expected }) => expected !== "everyone");
  const traps = readings.filter(({ trap }) => trap);
  const count = (outcome: Outcome) => withOutcome(readings, outcome).length;
  return [
    ...share("audiences_correct", count("correct"), readings.length),
    ...share("audiences_missed", count("missed"), withSubject.length),
    ...share("audiences_wrong", count("wrong"), readings.length),
    ...share("audiences_unanswered", count("unanswered"), readings.length - withSubject.length),
    ...share("traps_correct", withOutcome(traps, "correct").length, traps.length),
  ];
}

export type AudienceReport = Awaited<ReturnType<typeof evaluateAudiences>>;

/** Measures one model with no fallback model. */
export async function evaluateAudiences({
  client,
  model,
  timeoutMs,
  run = runLocally,
}: {
  client: LlmClient;
  model: string;
  timeoutMs: number;
  /** Runs the experiment. The default is the local loop. */
  run?: Runner;
}) {
  const experiment = audienceExperiment({ client, models: [model], timeoutMs });
  const { itemResults, runEvaluations, stopReason } = await run(experiment);
  const readings = itemResults.flatMap(readingsOf);
  return {
    model,
    /** Null for a complete report. */
    partial:
      stopReason &&
      `The audience experiment stopped at batch ${itemResults.length} of ${audienceBatches.length}.`,
    /** The rate limit that stopped the run, with the text of the provider. */
    stopReason,
    /** The rules that the eval sent. */
    rules: readings.length,
    correct: withOutcome(readings, "correct").length,
    missed: withOutcome(readings, "missed"),
    wrong: withOutcome(readings, "wrong"),
    unanswered: withOutcome(readings, "unanswered"),
    traps: readings.filter(({ trap }) => trap),
    hasSuggestion: readings.some(({ suggestion }) => suggestion !== null),
    evaluations: runEvaluations,
    errors: itemResults.flatMap(({ output }) => output.error ?? []),
  };
}

/** Two runs with the same hash used the same prompt text. `promptHash` has only the quiz prompts. */
export function audiencePromptHash(): string {
  const messages = audienceMessages([{ section: "Section", text: "Text." }]);
  const text = JSON.stringify(messages).replace(/rules-[0-9a-f]{8}/g, "rules");
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

const ROWS: [string, string][] = [
  ["Correct suggestions", "audiences_correct"],
  ["Missed suggestions, of the rules with a subject", "audiences_missed"],
  ["Wrong suggestions", "audiences_wrong"],
  ["No suggestion, of the rules for everyone", "audiences_unanswered"],
  ["Correct traps", "traps_correct"],
  ["Calls that reached the timeout", "verifier_timeout_rate"],
];

/** A Markdown table with one column for each model, and the rules to study below it. */
export function formatAudiences(reports: readonly AudienceReport[]): string {
  const cell = ({ evaluations }: AudienceReport, name: string) => {
    const evaluation = evaluations.find((item) => item.name === name);
    return evaluation ? formatShare(evaluation) : "no data";
  };
  const latency = ({ evaluations }: AudienceReport) => {
    const maximum = evaluations.find(({ name }) => name === "verifier_max_latency_ms");
    return maximum ? `${maximum.value} ms` : "no data";
  };
  const table = [
    `| Measure of the audiences | ${reports
      .map(({ model, partial }) => (partial ? `${model} (PARTIAL)` : model))
      .join(" | ")} |`,
    `|---|${reports.map(() => "---|").join("")}`,
    ...ROWS.map(
      ([label, name]) =>
        `| ${label} | ${reports.map((report) => cell(report, name)).join(" | ")} |`,
    ),
    `| Maximum latency of a call with an output | ${reports.map(latency).join(" | ")} |`,
  ].join("\n");
  const lists = reports.flatMap(({ model, partial, missed, wrong, traps, errors }) => [
    ...(partial ? [`PARTIAL: ${model}. ${partial}`] : []),
    formatList(`Missed by ${model}`, missed),
    formatList(`Wrong by ${model}`, wrong),
    formatList(`Traps, ${model}`, traps),
    ...(errors[0] === undefined ? [] : [`First error of ${model}: ${errors[0]}`]),
  ]);
  return [table, ...lists].join("\n\n");
}

function formatList(title: string, readings: readonly Reading[]): string {
  const lines = readings.map(
    ({ building, section, text, expected, suggestion }) =>
      `- ${building}, ${section}: "${text}" Expected: ${expected}. ` +
      `Suggestion: ${suggestion ?? "none"}.`,
  );
  return [`${title}:`, ...(lines.length === 0 ? ["- none"] : lines)].join("\n");
}
