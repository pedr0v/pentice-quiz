// Starts the app with the two annex buildings: `npm run demo`. For local use only.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

// `docs/flow.http` uses this port. A test uses another one.
const RULES_PORT = Number(process.env.RULES_PORT ?? 8931);
const FILES = ["house-rules-harbor-lofts.md", "house-rules-pine-court.md"];

// The app always reads the house rules from a URL, so the demo serves the two files.
createServer((request, response) => {
  const file = FILES.find((name) => request.url === `/${name}`);
  response.writeHead(file ? 200 : 404, { "Content-Type": "text/markdown; charset=utf-8" });
  response.end(file && readFileSync(join(import.meta.dirname, "../house-rules", file)));
})
  .listen(RULES_PORT, "127.0.0.1")
  // The server must not keep the process alive after the app stops.
  .unref();

const { env } = process;
env.DATABASE_PATH = "./data/demo.db";
env.HOUSE_RULES_URLS = FILES.map((name) => `http://127.0.0.1:${RULES_PORT}/${name}`).join(",");
// The app can read private addresses here, so no other machine may call it.
env.HOST = "127.0.0.1";
env.ALLOW_PRIVATE_URLS = "true";
env.OPS_TOKEN = randomBytes(16).toString("hex");
console.log(`Front desk: http://localhost:${env.PORT || 3000}/desk`);
console.log(`Operations token: ${env.OPS_TOKEN}`);

await import("../src/main.ts");
