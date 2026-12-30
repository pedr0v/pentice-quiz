import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { currentCommit, promptHash } from "../../eval/version.ts";
import { readLabeledRuns } from "../../eval/label-files.ts";
import { LABELS, type ReviewIndex } from "../../eval/review.ts";
import { answersOf, fillReview } from "../support/review-entries.ts";

type Env = Record<string, string>;

/** Runs the command with the provider stub. Each test has its own result folder. */
function runEval(args: string[], env: Env = {}, folder = resultFolder()) {
  const script = join(import.meta.dirname, "../../eval/run.ts");
  const stub = join(import.meta.dirname, "../support/provider-stub.ts");
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", stub, script, ...args],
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
  const readResult = (end: string) =>
    readFileSync(
      join(
        folder,
        files.find((file) => file.endsWith(end))!,
      ),
      "utf8",
    );
  return { status, stdout, stderr, files, readResult, folder };
}

function resultFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "pentice-quiz-eval-"));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  return folder;
}

const TIME = String.raw`\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d`;
const GATE = {
  EVAL_MIN_CATCH_RATE: "0.9",
  EVAL_MAX_FALSE_REJECTION: "0.1",
  EVAL_MAX_UNANSWERED_RATE: "0.1",
};

test("a model in the arguments replaces LLM_MODELS", () => {
  const { status, stdout } = runEval(["--only", "generator", "a/model"], { LLM_MODELS: "b/model" });
  expect(stdout).toContain("| Measure | openrouter:a/model |");
  expect(status).toBe(0);
});

test("without a model, the message names both ways to give one", () => {
  const { status, stderr } = runEval([], {});
  expect(stderr).toContain("LLM_MODELS");
  expect(stderr).toContain("npm run eval -- <provider>:<model>");
  expect(status).toBe(1);
});

describe("the providers", () => {
  const BOTH = { OPENROUTER_API_KEY: "openrouter-key", GEMINI_API_KEY: "google-key" };

  test.each(["generator", "verifier"])("show their names after a %s run", (only) => {
    const models = ["google:gemini-3.5-flash-lite", "some/model:free"];
    const { status, stdout, files, readResult } = runEval(["--only", only, ...models], BOTH);
    expect(stdout).toContain(
      "| Measure | google:gemini-3.5-flash-lite | openrouter:some/model:free |",
    );
    expect(files).toEqual([
      expect.stringMatching(new RegExp(`^${TIME}-google-gemini-3\\.5-flash-lite\\.json$`)),
      expect.stringMatching(new RegExp(`^${TIME}-openrouter-some-model-free\\.json$`)),
    ]);
    expect(readResult("lite.json")).toContain('"model": "google:gemini-3.5-flash-lite"');
    expect(status).toBe(0);
  });

  test("without a key are left out, but the gate does not permit that", () => {
    const args = [
      "--only",
      "verifier",
      "--set",
      "pairs",
      "--repeat",
      "1",
      "a/model",
      "google:gemini",
    ];
    const { status, stdout } = runEval(args);
    expect(stdout).toContain("Left out: google:gemini. GEMINI_API_KEY is empty.");
    expect(stdout).toContain("| Measure | openrouter:a/model |");
    expect(status).toBe(0);
    const gate = runEval(["--gate", ...args]);
    expect(gate.stderr).toContain(
      "The gate needs the key of each model.\nLeft out: google:gemini.",
    );
    expect(gate.status).toBe(1);
  });

  test.each([" ", "\n", "\r", "\t"])("do not show a key with %j at its end", (space) => {
    const run = runEval(["--only", "verifier", "--set", "pairs", "--repeat", "1", "dead/model"], {
      OPENROUTER_API_KEY: `secret-value${space}`,
    });
    const result = run.readResult(".json");
    expect(result).toContain("No such model Refused: [API key]");
    expect(result + run.stdout + run.stderr).not.toContain("secret-value");
  });

  test("without any key are an error", () => {
    const { status, stderr } = runEval(["google:gemini"], { OPENROUTER_API_KEY: "" });
    expect(stderr).toContain("Set an API key in .env");
    expect(status).toBe(1);
  });
});

describe("the models", () => {
  test("run 3 times by default, and the file name has the time", () => {
    const { status, stdout, files, readResult } = runEval(["a/model"]);
    expect(files).toEqual([
      expect.stringMatching(new RegExp(`^${TIME}-openrouter-a-model\\.json$`)),
    ]);
    const result = JSON.parse(readResult(".json"));
    expect(result).toMatchObject({
      model: "openrouter:a/model",
      partial: null,
      commit: currentCommit(),
      promptHash: promptHash(),
    });
    expect(result.verifier.runs).toHaveLength(3);
    expect(stdout).toContain("| Verifier: catch rate | 100% (100% to 100%, 3 runs) |");
    expect(stdout).toContain("LLM calls of this run: 321");
    expect(status).toBe(0);
  });

  test("run as many times as --repeat says", () => {
    const { status, readResult } = runEval(["--repeat", "2", "a/model"]);
    expect(JSON.parse(readResult(".json")).verifier.runs).toHaveLength(2);
    expect(status).toBe(0);
  });

  test("run one experiment, or the pairs only", () => {
    const generator = runEval(["--only", "generator", "a/model"]);
    expect(generator.stdout).toContain("LLM calls of this run: 6\n");
    expect(generator.status).toBe(0);
    const pairs = runEval(["--only", "verifier", "--set", "pairs", "--repeat", "1", "a/model"]);
    expect(pairs.stdout).toContain("| Verifier: pairs with two correct verdicts | 100% (33/33) |");
    expect(pairs.stdout).toContain("LLM calls of this run: 69\n");
    expect(pairs.status).toBe(0);
  });

  test("get a warning and the exit code 0 for a rate outside its limit", () => {
    const args = ["--gate", "--only", "verifier", "--set", "pairs", "--repeat", "1"];
    const good = runEval([...args, "a/model"], GATE);
    expect(good.stdout).not.toContain("WARNING");
    expect(good.stdout).toContain("The gate passed. Warnings: 0");
    expect(good.status).toBe(0);
    const strict = runEval([...args, "strict/model"], GATE);
    expect(strict.stdout).toContain(
      "openrouter:strict/model: false_rejection_rate is 1, maximum 0.1",
    );
    expect(strict.stdout).toContain("The gate passed. Warnings: 1");
    expect(strict.status).toBe(0);
    // The limits are optional.
    expect(runEval([...args, "strict/model"]).stdout).toContain("The gate passed. Warnings: 0");
  });

  test("fail the gate without an answer or with an incomplete run", () => {
    const args = ["--gate", "--only", "verifier", "--set", "pairs", "--repeat", "1"];
    const dead = runEval([...args, "dead/model"]);
    expect(dead.stderr).toContain(
      "The gate failed.\nopenrouter:dead/model: catch_rate has answers",
    );
    expect(dead.stdout).not.toContain("The gate passed");
    expect(dead.status).toBe(1);
    const stopped = runEval([...args, "a/model"], { STUB_ANSWERS: "10" });
    expect(stopped.stderr).toContain("The eval stopped.");
    expect(stopped.stdout).not.toContain("The gate passed");
    expect(stopped.status).toBe(1);
  });

  test("keep the finished runs after a stop on the rate limit", () => {
    // The generator needs 6 calls and each verifier run needs 105.
    const { status, stdout, stderr, files, readResult } = runEval(["a/model", "b/model"], {
      STUB_ANSWERS: "121",
    });
    expect(files).toEqual([expect.stringMatching(/-openrouter-a-model\.json$/)]);
    const { partial, verifier } = JSON.parse(readResult(".json"));
    expect(partial).toBe("The verifier experiment stopped in run 2 of 3, at item 13 of 105.");
    expect(verifier).toMatchObject({ runs: [{}], unfinishedRun: { items: 13 } });
    expect(stdout).toContain("| Measure | openrouter:a/model (PARTIAL) |");
    expect(stdout).toContain("| Verifier: catch rate | 100% (34/34) |");
    expect(stdout).toContain("LLM calls of this run: 127"); // 121 + 3 items with one more try
    expect(stderr).toContain("For 3 consecutive items, no LLM call gave an output");
    expect(stderr).toContain(
      "\n- openrouter:a/model: 429 Provider returned error (Test Provider: The model is temporarily " +
        "rate-limited upstream. Please retry shortly.)\n",
    );
    expect(stderr).not.toContain("probable reason");
    expect(stderr).toContain(files[0]);
    expect(status).toBe(1);
  });

  test("with the same result file are an error before the first call", () => {
    const { status, stdout, stderr } = runEval(["a/model", "b/model", "a/model"]);
    expect(stderr).toContain("Two models have the result file openrouter-a-model.json.");
    expect(stdout).toContain("LLM calls of this run: 0");
    expect(status).toBe(1);
  });
});

test.each(["0", "-1", "1.5", "two", ""])("--repeat=%s is an error", (value) => {
  const { status, stderr } = runEval([`--repeat=${value}`, "a/model"]);
  expect(stderr).toContain(`--repeat needs a whole number of 1 or more, not "${value}"`);
  expect(status).toBe(1);
});

test("--repeat without a number is an error", () => {
  const { status, stderr } = runEval(["a/model", "--repeat"]);
  expect(stderr).toContain("'--repeat <value>' argument missing");
  expect(status).toBe(1);
});

test.each([
  [["--pipeline", "--gate"], "--gate is for the verifier experiment"],
  [["--pipeline", "--set", "pairs"], "--set is for the verifier experiment"],
  [["--pipeline", "--only", "verifier"], "--only selects an experiment of one model"],
  [["--only", "generator", "--gate"], "It does not work with --only generator"],
  [["--only", "generator", "--set", "pairs"], "--set is for the verifier experiment"],
  [["--only", "generator", "--repeat", "1"], "--repeat is for the verifier experiment"],
  [["--only", "judge"], '--only needs generator or verifier, not "judge"'],
  [["--set", "seed"], '--set needs pairs, not "seed"'],
  [["--labels", "review.txt", "--set", "pairs"], "--labels needs one file"],
  [["--pipeline", "--repeat", "2"], "--repeat is for the verifier experiment"],
  [["--verifier", "b/model"], "--verifier needs --pipeline"],
  [["--pipeline", "--verifier=", "a/model"], "--verifier needs one model or more"],
  [["--pipeline", "--verifier", " , ", "a/model"], "--verifier needs one model or more"],
  [["--labels", "review.txt", "--pipeline"], "--labels needs one file"],
  [["--labels", "review.txt", "a/model"], "--labels needs one file"],
  [["--labels", "result.json"], "--labels needs a review file"],
  [["--labels", "no-such-file.review.txt"], "The eval cannot read the review file. ENOENT"],
])("%j is an error", (args, message) => {
  const { status, stdout, stderr } = runEval(args);
  expect(stderr).toContain(message);
  expect(stdout).toBe("");
  expect(status).toBe(1);
});

describe("--replay", () => {
  const COMMITTED = join(import.meta.dirname, "../../eval/results");
  const { runs, leftOut } = readLabeledRuns(COMMITTED);

  test("reads the labels that --labels prints", () => {
    expect(runs.length).toBeGreaterThanOrEqual(3);
    for (const { name, entries } of runs) {
      const { stdout } = runEval(["--labels", join(COMMITTED, `${name}.review.txt`)]);
      for (const label of LABELS) {
        const count = entries.filter((entry) => entry.label === label).length;
        expect(stdout).toContain(`| Label \`${label}\` | ${count} |`);
      }
    }
    expect(leftOut).toEqual(["2026-12-30T00-20-34-pipeline: the pipeline run is partial"]);
  });

  test("sends each labeled question one time to one model and writes a result file", () => {
    const { status, stdout, files, readResult } = runEval(["--replay", "strict/model"]);
    const count = runs.flatMap(({ entries }) => entries).length;
    expect(stdout).toContain(`LLM calls of this run: ${count}`);
    expect(stdout).toContain("Langfuse is off");
    expect(stdout).toContain("| `wrong` rejected, the catch rate | 100% (4/4) |");
    expect(files).toEqual([
      expect.stringMatching(new RegExp(`^${TIME}-openrouter-strict-model-replay\\.json$`)),
    ]);
    const result = JSON.parse(readResult(".json"));
    expect(result).toMatchObject({
      commit: currentCommit(),
      promptHash: promptHash(),
      model: "openrouter:strict/model",
      partial: null,
      caseCount: count,
    });
    expect(result.runs).toHaveLength(1);
    expect(status).toBe(0);
  });

  test("uses the time limit of the verifier, and fails if no question has an answer", () => {
    const { status, stdout, stderr } = runEval(["--replay", "silent/model"], {
      LLM_TIMEOUT_MS: "2",
      VERIFIER_TIMEOUT_MS: "3",
    });
    expect(stdout).toContain("| `ok` rejected or without an answer | 100% (110/110) |");
    expect(stderr).toContain("The model answered no question. No model gave a valid output.");
    expect(stderr).toContain("openrouter:silent/model: Timeout after 3 ms");
    expect(status).toBe(1);
  });

  test("does not fail if only one question has no answer", () => {
    const { status, stdout, stderr } = runEval(["--replay", "late/model"]);
    expect(stdout).toMatch(/\| Questions without an answer \| 1% \(1\/\d+\) \|/);
    expect(stderr).toBe("");
    expect(status).toBe(0);
  });

  test("a rate limit stops it, and the file has the unfinished run", () => {
    const { status, stdout, stderr, readResult } = runEval(["--replay", "strict/model"], {
      STUB_ANSWERS: "5",
    });
    expect(stdout).toContain("PARTIAL: The replay stopped in run 1 of 1, at item 8 of");
    expect(stderr).toContain("The eval stopped.");
    const { runs: finished, unfinishedRun } = JSON.parse(readResult(".json"));
    expect(finished).toEqual([]);
    expect(unfinishedRun.verdicts).toHaveLength(8);
    expect(status).toBe(1);
  });

  test.each([
    [["--replay"]],
    [["--replay", "a/model", "b/model"]],
    [["--replay", "a/model,google:b"]],
    [["--replay", "--gate", "a/model"]],
    [["--replay", "--pipeline", "a/model"]],
    [["--replay", "--only", "verifier", "a/model"]],
  ])("does not permit %j", (args) => {
    const { status, stderr } = runEval(args);
    expect(stderr).toContain("--replay needs one model and permits only the option --repeat.");
    expect(status).toBe(1);
  });
});

describe("--pipeline", () => {
  test("runs one provider for each role", () => {
    const args = ["--pipeline", "--verifier", "google:gemini", "openrouter:a/model"];
    const { status, stdout, readResult } = runEval(args, { GEMINI_API_KEY: "google-key" });
    expect(stdout).toContain("Generator: openrouter:a/model. Verifier: google:gemini");
    expect(stdout).toContain("Questions to label: 39\n");
    expect(JSON.parse(readResult(".json"))).toMatchObject({
      generatorModels: ["openrouter:a/model"],
      verifierModels: ["google:gemini"],
      partial: null,
      commit: currentCommit(),
      promptHash: promptHash(),
    });
    expect(readResult(".review.txt")).toContain("Verifier: google:gemini");
    expect(status).toBe(0);
  });

  const LABELS_ENV = { OPENROUTER_API_KEY: "", LLM_MODELS: "" };
  const readIndex = (folder: string): ReviewIndex => {
    const file = readdirSync(folder).find((name) => name.endsWith(".json"))!;
    return JSON.parse(readFileSync(join(folder, file), "utf8")).review;
  };
  /** Answers each entry as the stored answer and returns the path. */
  function labelReview(
    folder: string,
    change?: Parameters<typeof answersOf>[1],
    edit = (text: string) => text,
  ): string {
    const file = join(
      folder,
      readdirSync(folder).find((name) => name.endsWith(".review.txt"))!,
    );
    const answers = answersOf(readIndex(folder), change);
    writeFileSync(file, edit(fillReview(readFileSync(file, "utf8"), answers)));
    return file;
  }

  test("writes a result file and a review file, and --labels reads both", () => {
    const { status, stdout, files, folder } = runEval(["--pipeline", "a/model"]);
    expect(files).toEqual([
      expect.stringMatching(new RegExp(`^${TIME}-pipeline\\.json$`)),
      expect.stringMatching(new RegExp(`^${TIME}-pipeline\\.review\\.txt$`)),
    ]);
    expect(stdout).toContain("Questions to label: 39\n");
    expect(stdout).not.toContain("PARTIAL");
    expect(status).toBe(0);

    const labels = runEval(["--labels", labelReview(folder)], LABELS_ENV, folder);
    expect(labels.stdout).toContain("(`wrong_in_bank`) | 0% (0/39) | 0% (0/39) |");
    expect(labels.stdout).toContain("| Batches complete | 6/6 |");
    expect(labels.stdout).toContain("| Accepted by all five gates | 100% (39/39) |");
    expect(labels.stdout).not.toContain("LLM calls");
    expect(labels.status).toBe(0);
  });

  test("gives each run another order of the questions", () => {
    const orderOf = () => {
      const { entries } = readIndex(runEval(["--pipeline", "a/model"]).folder);
      return entries.map(({ building, question }) => `${building}: ${question.prompt}`);
    };
    const [first, second] = [orderOf(), orderOf()];
    expect(first).not.toEqual(second);
    expect(first.toSorted()).toEqual(second.toSorted());
  });

  test("uses the verifier list of the command", () => {
    const args = ["--pipeline", "--verifier", "strict/model", "a/model"];
    const { status, stdout, folder } = runEval(args);
    expect(stdout).toContain("Generator: openrouter:a/model. Verifier: openrouter:strict/model");
    // The person did not label yet, so the command shows no verdict.
    expect(stdout).not.toMatch(/reject|accept|agree|\| /i);
    expect(status).toBe(0);
    const labels = runEval(["--labels", labelReview(folder)], LABELS_ENV, folder);
    expect(labels.stdout).toContain("| Rejected by gate 5, verifier | 39 |");
    expect(labels.stdout).toContain("(`good_questions_rejected`) | 100% (39/39) |");
  });

  test("with a daily limit in the middle writes a partial result and fails", () => {
    const { status, stdout, stderr, files, readResult, folder } = runEval(
      ["--pipeline", "dead/model", "a/model"],
      { STUB_ANSWERS: "11", VERIFIER_MODELS: "a/model" },
    );
    // The first batch has 10 questions. The dead model does not hide the limit.
    const partial =
      "PARTIAL: 1 of 6 batches are complete. Batches with a generator error: 3. Batches that a " +
      "rate limit stopped: 0. Candidates that no gate checked: 0. Batches that did not run: 2.";
    expect(stdout).toContain(partial);
    expect(readResult(".review.txt").split("\n")[2]).toBe(partial);
    expect(stderr).toContain("The eval stopped. For 3 consecutive items");
    expect(stderr).toContain(
      "- openrouter:dead/model: 404 No such model Refused: [API key]\n- openrouter:a/model: 429 Provider",
    );
    for (const file of files) expect(stderr).toContain(file);
    expect(files).toHaveLength(2);
    expect(status).toBe(1);
    const labels = runEval(["--labels", labelReview(folder)], LABELS_ENV, folder);
    expect(labels.stdout).toContain(partial);
    expect(labels.stdout).toContain("| Batches complete | 1/6 |");
    expect(labels.stdout).toContain("First error: No model gave a valid output.");
    expect(labels.status).toBe(0);
  });

  test("with a stopped last batch is partial, but the message names no daily limit", () => {
    // The last batch has 4 questions. Its generator and one verifier call get an answer.
    const { status, stdout, stderr } = runEval(["--pipeline", "a/model"], { STUB_ANSWERS: "42" });
    expect(stdout).toContain("PARTIAL: 5 of 6 batches are complete.");
    expect(stdout).toContain("Candidates that no gate checked: 2.");
    expect(stderr).toContain("The pipeline run is partial");
    expect(stderr).not.toContain("The eval stopped");
    expect(status).toBe(1);
  });

  test("--labels finds a removed entry and a missing result file", () => {
    const { folder, files } = runEval(["--pipeline", "a/model"]);
    const file = labelReview(folder, undefined, (text) =>
      text
        .replace(/### question-39-[^]*?note:\n/, "")
        .replace("## Questions: 39", "## Questions: 38"),
    );
    const removed = runEval(["--labels", file], LABELS_ENV, folder);
    expect(removed.stderr).toMatch(
      /^Entry question-39-[0-9a-f]{8}: it is missing in the file\.\n$/,
    );
    expect(removed.status).toBe(1);

    rmSync(join(folder, files[0]!));
    const alone = runEval(["--labels", file], LABELS_ENV, folder);
    expect(alone.stderr).toContain("The eval cannot read the result file of this review. ENOENT");
    expect(alone.status).toBe(1);
  });

  test("--labels writes the disagreements to a second file, and reads it if it is filled", () => {
    const { folder } = runEval(["--pipeline", "a/model"]);
    const { entries } = readIndex(folder);
    const [first, second] = entries;
    const file = labelReview(folder, ({ id }) =>
      id === first!.id || id === second!.id ? ["none", "ok"] : undefined,
    );
    const confirmFile = file.replace(".review.txt", ".confirm.txt");
    const labels = () => runEval(["--labels", file], LABELS_ENV, folder);

    for (const run of [labels(), labels()]) {
      // An empty second file changes nothing.
      expect(run.stdout).toContain("NOT CONFIRMED: 2 of 39 entries");
      expect(run.stdout).toContain(confirmFile);
      expect(run.stdout).not.toContain("| ");
      expect(run.status).toBe(0);
    }
    const confirm = readFileSync(confirmFile, "utf8");
    expect(confirm.match(/^### /gm)).toHaveLength(2);

    writeFileSync(confirmFile, confirm.replace("confirm:\n", "confirm: mine\n"));
    const half = labels();
    expect(half.stderr).toMatch(/\.confirm\.txt has a problem\..*\nEntry .*: confirm is missing\./);
    expect(half.status).toBe(1);

    for (const written of ["Confirm: mine\n", " confirm: mine\n", "confirm:\nmine\n"]) {
      const text = confirm.replaceAll("confirm:\n", written);
      writeFileSync(confirmFile, text);
      const wrong = labels();
      expect(wrong.stderr).toMatch(/\nEntry .*: the eval cannot read the line /);
      expect(wrong.status).toBe(1);
      // The work of the person stays in the file.
      expect(readFileSync(confirmFile, "utf8")).toBe(text);
    }

    const filled = confirm
      .replace("confirm:\n", "confirm: mine\n")
      .replace("confirm:\n", "confirm: wrong\n");
    writeFileSync(confirmFile, filled);
    const final = labels();
    expect(final.stdout).toContain("The second step changed 1 of 39 entries.");
    expect(final.stdout).not.toContain("NOT CONFIRMED");
    expect(final.stdout).toContain("(`wrong_in_bank`) | 3% (1/39) | 3% (1/39) |");
    expect(final.status).toBe(0);
    expect(readFileSync(confirmFile, "utf8")).toBe(filled);
  });
});
