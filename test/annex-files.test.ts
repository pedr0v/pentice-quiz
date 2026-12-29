import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

// The seed bank uses these hashes as keys, so an accidental edit of an annex file must fail here.
const ANNEX_FILES = {
  "house-rules-harbor-lofts.md": "8989929a0ea146855f5df2b170f8086e4b8e5f4c173db7917cfc845adc8c45a9",
  "house-rules-pine-court.md": "dbf726e618819bc16412edfa4fc61d7f4a8d8ca2b9ee4ead87981b823baa70fb",
};

test.each(Object.entries(ANNEX_FILES))("%s keeps the text of the brief", (file, sha256) => {
  const content = readFileSync(new URL(`../house-rules/${file}`, import.meta.url));
  expect(createHash("sha256").update(content).digest("hex")).toBe(sha256);
});
