import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

/** Starts a local web server for one test and returns its address. */
export async function startServer(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Serves one Markdown document. The test can change or break it. */
export async function startSource(markdown: string) {
  const source = { url: "", markdown, status: 200 };
  const origin = await startServer((_, response) => {
    response.writeHead(source.status, { "content-type": "text/markdown; charset=utf-8" });
    response.end(source.markdown);
  });
  source.url = `${origin}/house-rules.md`;
  return source;
}
