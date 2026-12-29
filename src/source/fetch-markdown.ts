import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";
import { AppError } from "../errors.ts";

export type SourceOptions = { timeoutMs: number; allowPrivateUrls: boolean };

const MAX_BYTES = 200 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

/** Addresses that are not on the public internet. BlockList also checks IPv4-mapped IPv6. */
const privateAddresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 96], // unspecified, loopback and IPv4-compatible
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48], // local NAT64
  ["2002::", 16], // 6to4: it holds an IPv4 address
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10], // the old site-local range
  ["ff00::", 8],
] as const) {
  privateAddresses.addSubnet(network, prefix, "ipv6");
}

/**
 * Downloads the Markdown of a house-rules page.
 * Operations gives the URL, so each hop is checked: the app must not read internal services.
 */
export async function fetchMarkdown(sourceUrl: string, options: SourceOptions): Promise<string> {
  // One time limit covers all redirects and the body.
  const signal = AbortSignal.timeout(options.timeoutMs);
  let url = new URL(sourceUrl);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (!options.allowPrivateUrls) await assertPublicUrl(url);
    const response = await request(url, signal);

    const location = response.headers.get("location");
    if (REDIRECT_STATUSES.includes(response.status) && location) {
      await response.body?.cancel();
      const next = URL.parse(location, url);
      if (!next) throw rejected("The source redirects to a malformed address.");
      url = next;
      continue;
    }
    if (!response.ok) throw unavailable(`The source answered with status ${response.status}.`);
    assertTextContent(response);
    return assertMarkdown(await readBody(response, signal));
  }
  throw rejected(`The source has more than ${MAX_REDIRECTS} redirects.`);
}

async function assertPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== "https:") throw rejected("The source must use HTTPS.");
  const hostname = url.hostname.replace(/^\[|\]$/g, ""); // [::1] gives ::1
  let addresses;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch (cause) {
    throw unavailable(`The host ${hostname} has no address.`, cause);
  }
  for (const { address, family } of addresses) {
    if (privateAddresses.check(address, family === 6 ? "ipv6" : "ipv4")) {
      throw rejected("The source points to a private address.");
    }
  }
}

async function request(url: URL, signal: AbortSignal): Promise<Response> {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw rejected("The source must use HTTP or HTTPS.");
  }
  try {
    return await fetch(url, { redirect: "manual", signal });
  } catch (cause) {
    throw unavailable(
      signal.aborted ? "The source timed out." : "The source is not reachable.",
      cause,
    );
  }
}

function assertTextContent(response: Response): void {
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!type.startsWith("text/") || type.startsWith("text/html")) {
    throw rejected(`The source is not a text file. Its content type is "${type}".`);
  }
}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    // The size header can be absent or wrong, so the app counts the bytes.
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw rejected(`The source is larger than ${MAX_BYTES / 1024} KB.`);
      chunks.push(chunk);
    }
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    throw unavailable(signal.aborted ? "The source timed out." : "The download stopped.", cause);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch (cause) {
    throw rejected("The source is not UTF-8 text.", cause);
  }
}

function assertMarkdown(text: string): string {
  if (/^\s*<(!doctype|html)/i.test(text)) throw rejected("The source is an HTML page.");
  return text;
}

/** The source breaks a rule. A retry gives the same result. */
function rejected(message: string, cause?: unknown): AppError {
  return new AppError(422, "source_rejected", message, { cause });
}

/** The source does not work now. A retry can work. */
function unavailable(message: string, cause?: unknown): AppError {
  return new AppError(502, "source_unavailable", message, { cause });
}
