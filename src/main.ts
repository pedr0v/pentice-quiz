import { serve } from "@hono/node-server";
import { registerConfiguredBuildings } from "./buildings/register.ts";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./db/database.ts";
import { type Dependencies, logToStdout } from "./dependencies.ts";
import { closeInterruptedRuns } from "./generation/run.ts";
import { createApp } from "./http/app.ts";
import { createOpenRouterClient } from "./llm/client.ts";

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
          client: createOpenRouterClient(config.openRouterApiKey),
          generatorModels: config.generatorModels,
          verifierModels: config.verifierModels,
          timeoutMs: config.llmTimeoutMs,
        },
  now: () => new Date(),
  log: logToStdout,
};

closeInterruptedRuns(db, deps.now());
const server = serve({ fetch: createApp(deps).fetch, port: config.port }, ({ port }) => {
  deps.log({ event: "server_started", port });
});
function stop(signal: string): void {
  deps.log({ event: "server_stopping", signal });
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

await registerConfiguredBuildings(deps);
