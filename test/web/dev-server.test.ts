import { afterAll, beforeAll, expect, test } from "vitest";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
let origin: string;

beforeAll(async () => {
  server = await createServer({
    configFile: "web/vite.config.ts",
    logLevel: "silent",
    // A test must not write in node_modules or wait for the scan of the packages.
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: "127.0.0.1", port: 0, ws: false },
  });
  await server.listen();
  origin = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;
});
afterAll(() => server.close());

test.each([
  ["/q", "/guest/main.tsx"],
  ["/desk", "/desk/main.tsx"],
  ["/desk/questions?building=oak-house", "/desk/main.tsx"],
])("the development server has the page %s of the app", async (path, script) => {
  const response = await fetch(`${origin}${path}`, { headers: { accept: "text/html" } });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(script);
});

test("the development server opens the desk first, like the app", async () => {
  const response = await fetch(origin, { redirect: "manual" });
  expect(response.headers.get("location")).toBe("/desk");
});
