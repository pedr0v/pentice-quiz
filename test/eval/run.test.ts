import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatReview } from "../../eval/review.ts";
import { expect, onTestFinished, test } from "vitest";

/** Runs the command without a call to a real model. Each call gets HTTP 429. */
function runEval(args: string[], env: Record<string, string> = {}) {
  const script = join(import.meta.dirname, "../../eval/run.ts");
  const fetch = join(import.meta.dirname, "../support/rate-limited-fetch.ts");
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", fetch, script, ...args],
    {
      env: { PATH: process.env.PATH, OPENROUTER_API_KEY: "key", ...env },
      encoding: "utf8",
    },
  );
  return { status, stdout, stderr };
}

test("a model in the arguments replaces LLM_MODELS", () => {
  const { status, stderr } = runEval(["--gate", "a/model"], { LLM_MODELS: "" });
  expect(stderr).toContain("--gate needs EVAL_MIN_CATCH_RATE");
  expect(status).toBe(1);
});

test("without a model, the message names both ways to give one", () => {
  const { status, stderr } = runEval([], {});
  expect(stderr).toContain("LLM_MODELS");
  expect(stderr).toContain("npm run eval -- <model>");
  expect(status).toBe(1);
});

test("a rate limit on each model stops the eval and prints the number of calls", () => {
  const { status, stdout, stderr } = runEval(["a/model"], { LLM_MIN_INTERVAL_MS: "0" });
  expect(stderr).toContain("3 consecutive items got only HTTP 429 from each model");
  // Each item gets the first call and one retry.
  expect(stdout).toContain("LLM calls of this run: 6");
  expect(status).toBe(1);
});

test("models with the same result file are an error before the first call", () => {
  const { status, stdout, stderr } = runEval(["a/model", "b/model", "a/model"]);
  expect(stderr).toContain("Two models have the result file a-model.json.");
  expect(stdout).toContain("LLM calls of this run: 0");
  expect(status).toBe(1);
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
  [["--pipeline", "--gate"], "--gate reads the verifier experiment"],
  [["--pipeline", "--repeat", "2"], "--repeat is for the verifier experiment"],
  [["--verifier", "b/model"], "--verifier needs --pipeline"],
  [["--pipeline", "--verifier=", "a/model"], "--verifier needs one model or more"],
  [["--pipeline", "--verifier", " , ", "a/model"], "--verifier needs one model or more"],
  [["--labels", "review.txt", "--pipeline"], "--labels needs one file"],
  [["--labels", "review.txt", "a/model"], "--labels needs one file"],
  [["--labels", "no-such-file.txt"], "The eval cannot read the review file. ENOENT"],
])("%j is an error", (args, message) => {
  const { status, stdout, stderr } = runEval(args);
  expect(stderr).toContain(message);
  expect(stdout).toBe("");
  expect(status).toBe(1);
});

test("--pipeline stops on the rate limit in the same way", () => {
  const args = ["--pipeline", "--verifier", "b/one,b/two", "a/model"];
  const { status, stdout, stderr } = runEval(args, { LLM_MIN_INTERVAL_MS: "0" });
  expect(stdout).toContain("Measuring the pipeline");
  expect(stdout).toContain("LLM calls of this run: 6");
  expect(stderr).toContain("The eval stopped");
  expect(status).toBe(1);
});

test("--labels needs no key and calls no model", () => {
  const file = join(tmpdir(), `pentice-quiz-${process.pid}.review.txt`);
  onTestFinished(() => rmSync(file));
  writeFileSync(file, formatReview("Pipeline, today", { accepted: [], rejected: [] }));
  const { status, stdout } = runEval(["--labels", file], {
    OPENROUTER_API_KEY: "",
    LLM_MODELS: "",
  });
  expect(stdout).toContain("(`wrong_in_bank`) | no data |");
  expect(stdout).not.toContain("LLM calls");
  expect(status).toBe(0);
});
