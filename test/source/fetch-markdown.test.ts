import type { RequestListener, ServerResponse } from "node:http";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fetchMarkdown } from "../../src/source/fetch-markdown.ts";
import { startServer } from "../support/source-server.ts";

// Only a test about the timeout uses a short one. A busy machine can need more than 200 ms.
const PUBLIC_ONLY = { timeoutMs: 10_000, allowPrivateUrls: false };

const send = (response: ServerResponse, body: string | Buffer, type = "text/plain") => {
  response.writeHead(200, { "content-type": type });
  response.end(body);
};
const fetchFrom = async (handler: RequestListener, timeoutMs = 10_000) =>
  fetchMarkdown(`${await startServer(handler)}/rules.md`, { timeoutMs, allowPrivateUrls: true });

afterEach(() => {
  vi.unstubAllGlobals();
});

test("returns the text without a change", async () => {
  expect(await fetchFrom((_, response) => send(response, "# Títle — “x”\n"))).toBe(
    "# Títle — “x”\n",
  );
});

describe("rejects a wrong source", () => {
  test.each<[string, RequestListener, string]>([
    ["an HTML type", (_, r) => send(r, "<html></html>", "text/html"), "not a text file"],
    ["HTML with a text type", (_, r) => send(r, "\n<!DOCTYPE html>"), "HTML page"],
    ["a binary type", (_, r) => send(r, "x", "application/pdf"), "not a text file"],
    ["text that is not UTF-8", (_, r) => send(r, Buffer.from([0x23, 0xff, 0xfe])), "not UTF-8"],
    ["a body over 200 KB", (_, r) => send(r, "x".repeat(200 * 1024 + 1)), "larger than 200 KB"],
    [
      "a redirect loop",
      (_, r) => {
        r.writeHead(302, { location: "/again" });
        r.end();
      },
      "more than 3 redirects",
    ],
  ])("%s", async (_, handler, message) => {
    await expect(fetchFrom(handler)).rejects.toMatchObject({
      status: 422,
      code: "source_rejected",
      message: expect.stringContaining(message),
    });
  });
});

describe("reports a source that does not work now", () => {
  test.each<[string, RequestListener, string, number?]>([
    ["no answer", () => {}, "timed out", 200],
    [
      "a body that stops",
      (_, r) => {
        r.writeHead(200, { "content-type": "text/plain" });
        r.write("# Title");
      },
      "timed out",
      200,
    ],
    [
      "an error status",
      (_, r) => {
        r.writeHead(404);
        r.end();
      },
      "status 404",
    ],
  ])("%s", async (_, handler, message, timeoutMs) => {
    await expect(fetchFrom(handler, timeoutMs)).rejects.toMatchObject({
      status: 502,
      code: "source_unavailable",
      message: expect.stringContaining(message),
    });
  });
});

test("follows 3 redirects", async () => {
  const result = await fetchFrom((request, response) => {
    const step = Number(request.url!.replace(/\D/g, "") || 0);
    if (step === 3) return send(response, "# Rules");
    response.writeHead(302, { location: `/step-${step + 1}` });
    response.end();
  });
  expect(result).toBe("# Rules");
});

test.each(["http://", "https://[::1", "http://a:99999/"])(
  "a redirect to the malformed URL %s gives an error of the source",
  async (location) => {
    const result = fetchFrom((_, response) => {
      response.writeHead(302, { location });
      response.end();
    });
    await expect(result).rejects.toMatchObject({ status: 422, code: "source_rejected" });
  },
);

test("a public IPv6 address is not blocked", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(
      async () => new Response("# Rules", { headers: { "content-type": "text/markdown" } }),
    ),
  );
  for (const host of ["[2606:4700::1111]", "93.184.216.34"]) {
    expect(await fetchMarkdown(`https://${host}/rules.md`, PUBLIC_ONLY)).toBe("# Rules");
  }
});

describe("without ALLOW_PRIVATE_URLS", () => {
  test.each([
    ["http://example.com/rules.md", "HTTPS"],
    ["https://127.0.0.1/rules.md", "private address"],
    ["https://localhost/rules.md", "private address"],
    ["https://10.1.2.3/rules.md", "private address"],
    ["https://169.254.169.254/latest/meta-data", "private address"],
    ["https://[::1]/rules.md", "private address"],
    ["https://[::ffff:192.168.0.1]/rules.md", "private address"],
    ["https://[fd00::1]/rules.md", "private address"],
    ["https://[2002:a00:1::1]/rules.md", "private address"], // 6to4 of 10.0.0.1
    ["https://[64:ff9b::a00:1]/rules.md", "private address"], // NAT64 of 10.0.0.1
    ["https://[64:ff9b:1::a00:1]/rules.md", "private address"],
    ["https://[::a00:1]/rules.md", "private address"], // IPv4-compatible 10.0.0.1
    ["https://[fec0::1]/rules.md", "private address"],
  ])("blocks %s", async (url, message) => {
    const fetchSpy = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(fetchMarkdown(url, PUBLIC_ONLY)).rejects.toMatchObject({
      code: "source_rejected",
      message: expect.stringContaining(message),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("blocks a redirect from a public address to a private address", async () => {
    const fetchSpy = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 302, headers: { location: "https://10.0.0.1/" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    await expect(fetchMarkdown("https://93.184.216.34/r.md", PUBLIC_ONLY)).rejects.toThrow(
      "private address",
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
