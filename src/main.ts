import { serve } from "@hono/node-server";
import { registerConfiguredBuildings } from "./buildings/register.ts";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./db/database.ts";
import { type Dependencies, logToStdout } from "./dependencies.ts";
import { createApp } from "./http/app.ts";
import { secureRandom } from "./domain/random.ts";
import { scheduleRecurringJobs } from "./jobs/handlers.ts";
import { startWorker } from "./jobs/worker.ts";
import { createOpenRouterClient } from "./llm/client.ts";

// A host such as Fly stops the process some seconds after SIGTERM.
const JOB_STOP_LIMIT_MS = 10_000;

function readConfig() {
  try {
    return loadConfig(process.env);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

const config = readConfig();
const db = openDatabase(config.databasePath);
const deps: Dependencies = {
  db,
  config,
  llm:
    config.openRouterApiKey === undefined
      ? null
      : {
          client: createOpenRouterClient({
            apiKey: config.openRouterApiKey,
            minIntervalMs: config.llmMinIntervalMs,
          }),
          generatorModels: config.generatorModels,
          verifierModels: config.verifierModels,
          timeoutMs: config.llmTimeoutMs,
        },
  now: () => new Date(),
  random: secureRandom,
  log: logToStdout,
};

scheduleRecurringJobs(deps);
const worker = startWorker(deps);
const server = serve({ fetch: createApp(deps).fetch, port: config.port }, ({ port }) => {
  deps.log({ event: "server_started", port });
});
async function stop(signal: string): Promise<void> {
  deps.log({ event: "server_stopping", signal });
  await worker.stop(JOB_STOP_LIMIT_MS);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

await registerConfiguredBuildings(deps);
