import { spawn } from "node:child_process";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { annexMarkdown } from "../eval/sets.ts";
import { freePort } from "./support/free-port.ts";
import { startSource } from "./support/source-server.ts";

test("the app gives VERIFIER_TIMEOUT_MS to the verifier", async () => {
  const source = await startSource(annexMarkdown("harbor-lofts"));
  const stub = join(import.meta.dirname, "support/openrouter-stub.ts");
  const app = spawn(
    process.execPath,
    ["--import", stub, join(import.meta.dirname, "../src/main.ts")],
    {
      env: {
        PATH: process.env.PATH,
        PORT: await freePort(),
        HOST: "127.0.0.1",
        DATABASE_PATH: ":memory:",
        HOUSE_RULES_URLS: source.url,
        ALLOW_PRIVATE_URLS: "true",
        OPENROUTER_API_KEY: "key",
        LLM_MODELS: "stub/writer",
        VERIFIER_MODELS: "silent/model",
        LLM_TIMEOUT_MS: "20000",
        VERIFIER_TIMEOUT_MS: "20",
        LLM_MIN_INTERVAL_MS: "0",
        LLM_MAX_CALLS_PER_RUN: "10",
      },
    },
  );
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
  expect(output).toContain("silent/model: Timeout after 20 ms");
});
