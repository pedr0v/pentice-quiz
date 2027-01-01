const TIMEOUT_MS = 20_000;

/** An answer of the API with an error code, for example `invite_expired`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** More data about the error. Its shape depends on the code. */
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** The request did not reach the API, or the answer did not come back. */
export class ConnectionError extends Error {}

/** Calls the API. The token goes into a header, never into the URL. */
export async function callApi<T>(
  token: string,
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    text = await response.text();
  } catch (cause) {
    throw new ConnectionError("No connection to the API", { cause });
  }
  type ErrorBody = { error?: { code: string; message: string; details?: unknown } };
  const json = parseJson(text) as ErrorBody | undefined;
  if (response.ok && json !== undefined) return json as T;
  // A proxy can answer with an HTML page.
  const { code, message, details } = json?.error ?? {
    code: "unexpected_answer",
    message: "The server has a problem.",
  };
  throw new ApiError(response.status, code, message, details);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
