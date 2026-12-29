import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createApp } from "../../src/http/app.ts";
import { testApp } from "../support/test-app.ts";

function builtApp() {
  const folder = mkdtempSync(join(tmpdir(), "pentice-web-"));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  mkdirSync(join(folder, "assets"));
  writeFileSync(join(folder, "guest.html"), "<title>guest</title>");
  writeFileSync(join(folder, "desk.html"), "<title>desk</title>");
  writeFileSync(join(folder, "assets/a-1234.js"), "1");
  return createApp(testApp().deps, folder);
}

test.each([
  ["/q", "guest"],
  ["/desk", "desk"],
  ["/desk/questions", "desk"],
])("%s gives the %s page with a strict content policy", async (path, title) => {
  const response = await builtApp().request(path);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(`<title>${title}</title>`);
  expect(response.headers.get("content-type")).toContain("text/html");
  expect(response.headers.get("cache-control")).toBe("no-cache");
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'self'; frame-ancestors 'none'",
  );
});

test("a file with a hash in its name stays in the cache, and an unknown file gives 404", async () => {
  const app = builtApp();
  const file = await app.request("/assets/a-1234.js");
  expect(file.headers.get("cache-control")).toContain("immutable");
  expect((await app.request("/assets/none.js")).status).toBe(404);
  expect((await app.request("/assets/..%2Fguest.html")).status).toBe(404);
  expect((await app.request("/")).headers.get("location")).toBe("/desk");
});

test("without a build, the page says which command is missing", async () => {
  const app = createApp(testApp().deps, "/no/such/folder");
  const response = await app.request("/q");
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: "web_not_built" } });
});
