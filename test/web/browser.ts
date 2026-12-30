import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import type { testApp } from "../support/test-app.ts";

type SentRequest = { method: string; url: string; body: unknown };

/**
 * Connects the `fetch` of a page to the app in this process. It records each request.
 * `fail` can answer a request in place of the app, or throw as a lost connection does.
 */
export function connectBrowser(app: ReturnType<typeof testApp>) {
  const requests: SentRequest[] = [];
  const realFetch = globalThis.fetch;
  const browser = {
    requests,
    fail: null as null | ((request: SentRequest) => Response | null | Promise<Response | null>),
    count: (method: string, url: RegExp) =>
      requests.filter((request) => request.method === method && url.test(request.url)).length,
  };
  vi.stubGlobal("fetch", async (url: string | URL | Request, init: RequestInit = {}) => {
    // The app itself reads the source of the house rules with an absolute URL.
    if (typeof url !== "string" || !url.startsWith("/")) return realFetch(url, init);
    const { method = "GET", headers, body } = init;
    const sent = { method, url, body: body ? JSON.parse(String(body)) : undefined };
    requests.push(sent);
    const failure = await browser.fail?.(sent);
    return failure ?? app.app.request(url, { method, headers, body });
  });
  return browser;
}

export const lostConnection = (): never => {
  throw new TypeError("fetch failed");
};

/** Each test starts with an empty page, storage and URL. */
export function resetBrowserAfterEach(): void {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });
}
