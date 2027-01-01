import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  audienceBatches,
  audiencePromptHash,
  audienceSet,
  evaluateAudiences,
  formatAudiences,
  outcomeOf,
} from "../../eval/audience-experiment.ts";
import { langfuseRunner } from "../../eval/experiment.ts";
import { ANNEX_BUILDINGS, annexHouseRules } from "../../eval/sets.ts";
import { passageText, splitPassages } from "../../src/domain/passages.ts";
import { RateLimitedError } from "../../src/llm/client.ts";
import { type Audience, AUDIENCES } from "../../src/rule-updates/contract.ts";
import { type FakeReply, fakeClient, lastMessage } from "../support/fake-llm.ts";
import { langfuseFor, startLangfuseServer } from "../support/langfuse-server.ts";

describe("the labeled set", () => {
  test("has exactly the rules of the two annex files, in their order", () => {
    const rules = ANNEX_BUILDINGS.flatMap((building) =>
      annexHouseRules(building).sections.flatMap(({ name, text }) =>
        splitPassages(text).map((passage) => ({
          building,
          section: name,
          text: passageText(passage),
        })),
      ),
    );
    expect(audienceSet.map(({ building, section, text }) => ({ building, section, text }))).toEqual(
      rules,
    );
    const countOf = (name: string) => rules.filter(({ building }) => building === name).length;
    expect([countOf("harbor-lofts"), countOf("pine-court")]).toEqual([36, 41]);
  });

  test("has 13 rules with a subject and 6 traps for everyone", () => {
    const count = (audience: Audience) =>
      audienceSet.filter((rule) => rule.audience === audience).length;
    expect(Object.fromEntries(AUDIENCES.map((audience) => [audience, count(audience)]))).toEqual({
      everyone: 64,
      car: 9,
      pet: 2,
      children: 2,
    });
    const traps = audienceSet.filter(({ trap }) => trap);
    expect(traps).toHaveLength(6);
    expect(traps.every(({ audience }) => audience === "everyone")).toBe(true);
  });
});

test.each<[Audience, Audience | null, string]>([
  ["car", "car", "correct"],
  ["everyone", "everyone", "correct"],
  ["car", "everyone", "missed"],
  ["car", null, "missed"],
  ["car", "pet", "wrong"],
  ["everyone", "car", "wrong"],
  ["everyone", null, "unanswered"],
])("for the audience %s, the suggestion %s is %s", (expected, suggestion, outcome) => {
  expect(outcomeOf({ expected, suggestion })).toBe(outcome);
});

const PARKING_PRICE =
  "A spot must be booked in advance and costs $18 per night; it is not included in the reservation.";
const CATS = "Cats and other animals are not allowed.";
const SHED = "Bags go to the shed by the parking lot, never to the hallway.";
const CHECK_IN = "Check-in opens at 4:00 PM.";

/** Answers like a person, except for the given rules. Null leaves the rule out. */
const reader = (changes: Record<string, Audience | null> = {}) =>
  fakeClient((request): FakeReply => {
    const lines = lastMessage(request).split("\n").slice(1, -1);
    const audiences = lines.flatMap((line, rule) => {
      const { text, audience } = audienceSet.find((item) =>
        line.endsWith(JSON.stringify(item.text)),
      )!;
      const label = text in changes ? changes[text]! : audience;
      return label === null ? [] : [{ rule, audience: label }];
    });
    return JSON.stringify({ audiences });
  });

const CHANGES = {
  [PARKING_PRICE]: "everyone",
  [CATS]: null,
  [SHED]: "car",
  [CHECK_IN]: null,
} as const;

describe("the experiment", () => {
  test("sends the batches of the app, and no batch has two buildings", () => {
    expect(audienceBatches.map(({ input }) => [input.id, input.rules.length])).toEqual([
      ["harbor-lofts: batch 1", 36],
      ["pine-court: batch 1", 40],
      ["pine-court: batch 2", 1],
    ]);
  });

  test("gives a perfect result for a correct model", async () => {
    const client = reader();
    const report = await evaluateAudiences({ client, model: "m", timeoutMs: 1000 });
    expect(report).toMatchObject({
      partial: null,
      rules: 77,
      correct: 77,
      missed: [],
      wrong: [],
      unanswered: [],
      errors: [],
    });
    expect(client.requests).toHaveLength(3);
  });

  test("counts and names the missed, wrong and unanswered rules", async () => {
    const report = await evaluateAudiences({
      client: reader(CHANGES),
      model: "m",
      timeoutMs: 1000,
    });
    expect(report.correct).toBe(73);
    expect(report.missed).toMatchObject([
      { text: PARKING_PRICE, expected: "car", suggestion: "everyone" },
      { text: CATS, expected: "pet", suggestion: null },
    ]);
    expect(report.wrong).toMatchObject([{ text: SHED, expected: "everyone", suggestion: "car" }]);
    expect(report.unanswered).toMatchObject([{ text: CHECK_IN, suggestion: null }]);
    expect(report.traps).toHaveLength(6);

    const table = formatAudiences([report]);
    expect(table).toContain("| Correct suggestions | 95% (73/77) |");
    expect(table).toContain("| Missed suggestions, of the rules with a subject | 15% (2/13) |");
    expect(table).toContain("| Wrong suggestions | 1% (1/77) |");
    expect(table).toContain("| Correct traps | 83% (5/6) |");
    expect(table).toContain(
      `Missed by m:\n- harbor-lofts, Parking: "${PARKING_PRICE}" Expected: car. Suggestion: everyone.\n` +
        `- pine-court, Pets: "${CATS}" Expected: pet. Suggestion: none.\n\n` +
        `Wrong by m:\n- pine-court, Waste: "${SHED}" Expected: everyone. Suggestion: car.`,
    );
  });

  test("measures the suggestion after the word check", async () => {
    const report = await evaluateAudiences({
      client: reader({ [CHECK_IN]: "car" }),
      model: "m",
      timeoutMs: 1000,
    });
    expect(report.correct).toBe(77);
  });

  test("a model with an error misses each rule with a subject", async () => {
    const client = fakeClient(() => new Error("502 Bad gateway"));
    const report = await evaluateAudiences({ client, model: "m", timeoutMs: 1000 });
    expect(report).toMatchObject({ correct: 0, wrong: [], hasSuggestion: false });
    expect(report.missed).toHaveLength(13);
    expect(report.unanswered).toHaveLength(64);
    expect(formatAudiences([report])).toContain("First error of m: No model gave a valid output.");
  });

  test("a rate limit that does not end makes the report partial", async () => {
    const client = fakeClient(() => new RateLimitedError("429 Limit", 0));
    const report = await evaluateAudiences({ client, model: "m", timeoutMs: 1000 });
    expect(report.partial).toBe("The audience experiment stopped at batch 3 of 3.");
    expect(report.stopReason).toContain("429 Limit");
    expect(formatAudiences([report])).toContain("| Measure of the audiences | m (PARTIAL) |");
  });

  test("in Langfuse gives the same numbers as the local loop", async () => {
    const input = { model: "m", timeoutMs: 1000 };
    const local = await evaluateAudiences({ ...input, client: reader(CHANGES) });
    const server = await startLangfuseServer();
    const langfuse = langfuseFor(server.url);
    const run = langfuseRunner(langfuse.client, { runName: "m @ abc1234", metadata: {} });
    const recorded = await evaluateAudiences({ ...input, client: reader(CHANGES), run });
    await langfuse.stop();

    const { evaluations: _local, ...localNumbers } = local;
    const { evaluations: _recorded, ...recordedNumbers } = recorded;
    expect(recordedNumbers).toEqual(localNumbers);
    expect(server.spans().filter(({ name }) => name === "experiment-item-run")).toHaveLength(3);
    const runScores = server.scores().filter(({ datasetRunId }) => datasetRunId !== undefined);
    expect(runScores.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "audiences_correct",
        "audiences_missed",
        "audiences_wrong",
        "traps_correct",
      ]),
    );
  });

  test("the hash of the prompt does not change between two calls", () => {
    expect(audiencePromptHash()).toBe(audiencePromptHash());
    expect(audiencePromptHash()).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("--audiences", () => {
  function runEval(args: string[], env: Record<string, string> = {}) {
    const folder = mkdtempSync(join(tmpdir(), "pentice-quiz-audiences-"));
    onTestFinished(() => rmSync(folder, { recursive: true }));
    const path = (file: string) => join(import.meta.dirname, file);
    const stubs = ["../support/provider-stub.ts", "audience-stub.ts"];
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [...stubs.flatMap((stub) => ["--import", path(stub)]), path("../../eval/run.ts"), ...args],
      {
        env: {
          PATH: process.env.PATH,
          OPENROUTER_API_KEY: "key",
          LLM_MIN_INTERVAL_MS: "0",
          EVAL_RESULTS_FOLDER: folder,
          ...env,
        },
        encoding: "utf8",
      },
    );
    const files = readdirSync(folder).toSorted();
    const results = files.map((file) => JSON.parse(readFileSync(join(folder, file), "utf8")));
    return { status, stdout, stderr, files, results };
  }

  test("measures each model of the command and writes one file for each", () => {
    const { status, stdout, stderr, files, results } = runEval([
      "--audiences",
      "a/model",
      "simple/model",
    ]);
    expect(stderr).toBe("");
    expect(stdout).toContain(
      "| Measure of the audiences | openrouter:a/model | openrouter:simple/model |",
    );
    expect(stdout).toContain("| Correct suggestions | 100% (77/77) | 83% (64/77) |");
    expect(stdout).toContain("LLM calls of this run: 6\n");
    expect(files).toEqual([
      expect.stringMatching(/-openrouter-a-model-audiences\.json$/),
      expect.stringMatching(/-openrouter-simple-model-audiences\.json$/),
    ]);
    expect(results[0]).toMatchObject({
      model: "openrouter:a/model",
      audiencePromptHash: audiencePromptHash(),
      correct: 77,
    });
    expect(results[1].missed).toHaveLength(13);
    expect(status).toBe(0);
  });

  test("without a model uses the verifier list, as the app does", () => {
    const env = { LLM_MODELS: "a/model", VERIFIER_MODELS: "simple/model" };
    const { status, results } = runEval(["--audiences"], env);
    expect(results.map(({ model }) => model)).toEqual(["openrouter:simple/model"]);
    expect(status).toBe(0);
  });

  test("fails if a model gives no suggestion, and keeps the other result", () => {
    const { status, stderr, files } = runEval(["--audiences", "dead/model", "a/model"]);
    expect(stderr).toContain("No suggestion came from: openrouter:dead/model");
    expect(files).toHaveLength(2);
    expect(status).toBe(1);
  });

  test.each([
    [["--gate"]],
    [["--pipeline"]],
    [["--replay"]],
    [["--only", "verifier"]],
    [["--set", "pairs"]],
    [["--repeat", "2"]],
    [["--verifier", "b/model"]],
  ])("does not permit %j", (args) => {
    const { status, stdout, stderr } = runEval(["--audiences", ...args, "a/model"]);
    expect(stderr).toContain("--audiences permits no other option, only the names of the models.");
    expect(stdout).toBe("");
    expect(status).toBe(1);
  });
});
