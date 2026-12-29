/** `node --import` loads this file, so a child process gets HTTP 429 and calls no real model. */
globalThis.fetch = async () =>
  Response.json(
    { error: { message: "Daily limit" } },
    { status: 429, headers: { "retry-after": "0" } },
  );
