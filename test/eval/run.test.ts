import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";

/** Runs the command without a call to a model. `--gate` without limits stops before the first one. */
function runEval(args: string[], env: Record<string, string>) {
  const script = join(import.meta.dirname, "../../eval/run.ts");
  const { status, stderr } = spawnSync(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH, OPENROUTER_API_KEY: "key", ...env },
    encoding: "utf8",
  });
  return { status, stderr };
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
