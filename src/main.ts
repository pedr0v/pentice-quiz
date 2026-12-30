import { serve } from "@hono/node-server";
import { registerConfiguredBuildings } from "./buildings/register.ts";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./db/database.ts";
import { type Dependencies, logToStdout } from "./dependencies.ts";
import { createApp } from "./http/app.ts";
import { secureRandom } from "./domain/random.ts";
import { closeAbandonedRuns } from "./generation/run.ts";
import { scheduleRecurringJobs } from "./jobs/handlers.ts";
import { startWorker } from "./jobs/worker.ts";
import { createLlmClient } from "./llm/client.ts";
import { startLangfuse } from "./observability/langfuse.ts";

// A host such as Fly stops the process some seconds after SIGTERM.
const JOB_STOP_LIMIT_MS = 10_000;

/** A wrong variable or a changed migration needs a person. The message is enough, without a stack. */
function orExit<T>(start: () => T): T {
  try {
    return start();
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

const config = orExit(() => loadConfig(process.env));
const db = orExit(() => openDatabase(config.databasePath));
const langfuse = startLangfuse(config.langfuse);
const deps: Dependencies = {
  db,
  config,
  llm:
    config.apiKeys.size === 0
      ? null
      : {
          client: createLlmClient({
            apiKeys: config.apiKeys,
            minIntervalMs: config.llmMinIntervalMs,
          }),
          generatorModels: config.generatorModels,
          verifierModels: config.verifierModels,
          timeoutMs: config.llmTimeoutMs,
          verifierTimeoutMs: config.verifierTimeoutMs,
        },
  langfuse: langfuse?.client ?? null,
  now: () => new Date(),
  random: secureRandom,
  log: logToStdout,
};

for (const skipped of config.skippedModels) deps.log({ event: "llm_model_skipped", ...skipped });
deps.log(
  langfuse
    ? { event: "langfuse_started" }
    : { event: "langfuse_disabled", reason: "LANGFUSE_PUBLIC_KEY or LANGFUSE_SECRET_KEY is empty" },
);
closeAbandonedRuns(db, deps.now());
scheduleRecurringJobs(deps);
const worker = startWorker(deps);
const server = serve(
  { fetch: createApp(deps).fetch, port: config.port, hostname: config.host },
  ({ address, port }) => deps.log({ event: "server_started", address, port }),
);
async function stop(signal: string): Promise<void> {
  deps.log({ event: "server_stopping", signal });
  await worker.stop(JOB_STOP_LIMIT_MS);
  server.close(async () => {
    db.close();
    await langfuse?.stop();
    process.exit(0);
  });
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

await registerConfiguredBuildings(deps);
