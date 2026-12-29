import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";

async function freePort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return String(port);
}

/** Starts the demo in an empty folder and returns its output after the server started. */
async function startDemo() {
  const folder = mkdtempSync(join(tmpdir(), "pentice-quiz-demo-"));
  const port = await freePort();
  const demo = spawn(process.execPath, [join(import.meta.dirname, "../scripts/demo.ts")], {
    cwd: folder,
    env: { PATH: process.env.PATH, PORT: port, RULES_PORT: await freePort(), OPS_TOKEN: "own" },
  });
  const exited = new Promise((resolve) => demo.once("exit", resolve));
  onTestFinished(async () => {
    demo.kill("SIGKILL");
    await exited;
    rmSync(folder, { recursive: true });
  });
  let output = "";
  await new Promise<void>((resolve, reject) => {
    demo.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("server_started")) resolve();
    });
    demo.once("exit", () => reject(new Error(`The demo stopped: ${output}`)));
  });
  const [, token] = /Operations token: (\S+)/.exec(output)!;
  return { output, token: token!, url: `http://127.0.0.1:${port}/api/buildings` };
}

test("the demo listens on this machine only, with a new token at each start", async () => {
  const first = await startDemo();
  const second = await startDemo();
  expect(first.output).toContain('"address":"127.0.0.1"');
  expect(first.token).toMatch(/^[0-9a-f]{32}$/);
  expect(second.token).not.toBe(first.token);

  const statusWith = async (token: string) =>
    (await fetch(first.url, { headers: { Authorization: `Bearer ${token}` } })).status;
  expect(await statusWith(first.token)).toBe(200);
  expect(await statusWith("local-operations-token")).toBe(401);
});
