import { expect, test } from "vitest";
import { splitModelId, toModelId } from "../../src/llm/providers.ts";

test.each([
  // The settings and the result files before the provider names have these IDs.
  [
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
    { provider: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" },
  ],
  [
    "google/gemma-4-31b-it:free",
    "openrouter:google/gemma-4-31b-it:free",
    { provider: "openrouter", model: "google/gemma-4-31b-it:free" },
  ],
  [
    "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
    "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
    { provider: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" },
  ],
  [
    "google:gemini-3.5-flash-lite",
    "google:gemini-3.5-flash-lite",
    { provider: "google", model: "gemini-3.5-flash-lite" },
  ],
  [
    "openrouter/auto",
    "openrouter:openrouter/auto",
    { provider: "openrouter", model: "openrouter/auto" },
  ],
])("%s means %s", (entry, id, parts) => {
  expect(toModelId(entry)).toBe(id);
  expect(splitModelId(id)).toEqual(parts);
});

test.each([
  "gogle:gemini-3.5-flash-lite",
  "openroter:nvidia/nemotron-3-ultra-550b-a55b:free",
  "Google:gemini-3.5-flash-lite",
  "constructor:model",
  "gemini-3.5-flash-lite",
  "googles",
  "google",
  "google:",
  "googles:model",
  "openrouter",
  "openrouters",
  "openrouter:",
  ":model",
  ":",
  "",
  " ",
  "google: ",
  "google: gemini",
  "google :gemini",
  " google:gemini",
  "vendor/some model",
  "/model",
])("%j is not a model", (entry) => {
  expect(toModelId(entry)).toBeNull();
});
