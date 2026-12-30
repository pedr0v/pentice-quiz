import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { annexMarkdown } from "../eval/sets.ts";
import { freePort } from "./support/free-port.ts";
import { startSource } from "./support/source-server.ts";

const STUB = join(import.meta.dirname, "support/provider-stub.ts");
const MAIN = join(import.meta.dirname, "../src/main.ts");

test("a key without a usable model stops the app with a clear message", () => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", STUB, MAIN], {
    env: {
      PATH: process.env.PATH,
      DATABASE_PATH: ":memory:",
      GEMINI_API_KEY: "google-secret",
      LLM_MODELS: "openrouter:stub/writer",
    },
    encoding: "utf8",
    // An app that starts does not stop alone.
    timeout: 10_000,
  });
  expect(stderr).toContain("LLM_MODELS has no model of a provider with a key.");
  expect(stderr).toContain(".env.example");
  expect(stderr).toContain("openrouter:stub/writer needs OPENROUTER_API_KEY.");
  expect(stdout + stderr).not.toContain("google-secret");
  expect(status).toBe(1);
});

test("the app logs a model without a key, and gives VERIFIER_TIMEOUT_MS to the verifier", async () => {
  const source = await startSource(annexMarkdown("harbor-lofts"));
  const app = spawn(process.execPath, ["--import", STUB, MAIN], {
    env: {
      PATH: process.env.PATH,
      PORT: await freePort(),
      HOST: "127.0.0.1",
      DATABASE_PATH: ":memory:",
      HOUSE_RULES_URLS: source.url,
      ALLOW_PRIVATE_URLS: "true",
      GEMINI_API_KEY: "google-secret",
      LLM_MODELS: "openrouter:stub/writer,google:stub/writer",
      VERIFIER_MODELS: "openrouter:stub/writer,google:silent/model",
      LLM_TIMEOUT_MS: "20000",
      VERIFIER_TIMEOUT_MS: "20",
      LLM_MIN_INTERVAL_MS: "0",
      LLM_MAX_CALLS_PER_RUN: "10",
    },
  });
  const exited = new Promise((resolve) => app.once("exit", resolve));
  onTestFinished(async () => {
    app.kill("SIGKILL");
    await exited;
  });
  let output = "";
  await new Promise<void>((resolve, reject) => {
    app.stderr.on("data", (chunk) => (output += chunk));
    app.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("generation_finished")) resolve();
    });
    app.once("exit", () => reject(new Error(`The app stopped: ${output}`)));
  });
  expect(output).toContain("google:silent/model: Timeout after 20 ms");
  // The model is in both lists, but the log has one line for it.
  expect(output.split('"event":"llm_model_skipped"')).toHaveLength(2);
  expect(output).toContain('"model":"openrouter:stub/writer","missing":"OPENROUTER_API_KEY"');
  expect(output).not.toContain("google-secret");
});
