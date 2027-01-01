import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";

const example = parseEnv(
  readFileSync(new URL("../.env.example", import.meta.url), "utf8"),
) as Record<string, string>;

const BOTH_KEYS = { OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "g" };

test("the example file is a valid configuration without secrets", () => {
  const config = loadConfig(example);
  expect(config.apiKeys.size).toBe(0);
  expect(config.opsToken).toBeUndefined();
  // Each provider then has its own interval.
  expect(config.llmMinIntervalMs).toBeUndefined();
  expect(config.quiz).toEqual({
    passThreshold: 0.7,
    maxAttempts: 3,
    strategy: "by_section",
    quizLength: 6,
    attemptTtlHours: 72,
    missedMinAnswers: 5,
  });
});

test("the defaults are the same as the values of the example file", () => {
  const {
    houseRulesUrls: _,
    generatorModels: __,
    verifierModels: ___,
    skippedModels: ____,
    ...rest
  } = loadConfig(example);
  expect(loadConfig({})).toMatchObject(rest);
});

test("the deployment uses the models of the example file", () => {
  const fly = readFileSync(new URL("../fly.toml", import.meta.url), "utf8");
  expect(fly).toContain(`LLM_MODELS = "${example.LLM_MODELS}"`);
  expect(fly).not.toContain("LLM_MIN_INTERVAL_MS");
});

test("the verifier uses the generator models in reverse order by default", () => {
  const env = { ...BOTH_KEYS, LLM_MODELS: "v/a, google:b,v/c" };
  expect(loadConfig(env).verifierModels).toEqual(["openrouter:v/c", "google:b", "openrouter:v/a"]);
  expect(loadConfig({ ...env, VERIFIER_MODELS: "v/d" }).verifierModels).toEqual(["openrouter:v/d"]);
});

test("the first generator and the first verifier of the example are from two providers", () => {
  const { generatorModels, verifierModels } = loadConfig({ ...example, ...BOTH_KEYS });
  expect(generatorModels[0]).toMatch(/^openrouter:/);
  expect(verifierModels[0]).toMatch(/^google:/);
});

test.each(["", " ", "\t"])("the value %j means not set", (value) => {
  const config = loadConfig({ LLM_MIN_INTERVAL_MS: value, QUIZ_LENGTH: value, OPS_TOKEN: value });
  expect(config.llmMinIntervalMs).toBeUndefined();
  expect(config.quiz.quizLength).toBe(6);
  expect(config.opsToken).toBeUndefined();
});

describe("a model whose provider has no key", () => {
  const OPENROUTER = "openrouter:v/a";
  const GOOGLE = "google:b";
  const LLM_MODELS = `${OPENROUTER},${GOOGLE}`;

  test("is not in its list, and the app knows the missing variable", () => {
    const config = loadConfig({ GEMINI_API_KEY: "g", LLM_MODELS, VERIFIER_MODELS: LLM_MODELS });
    expect(config).toMatchObject({
      generatorModels: [GOOGLE],
      verifierModels: [GOOGLE],
      skippedModels: [{ model: OPENROUTER, missing: "OPENROUTER_API_KEY" }],
    });
    expect([...config.apiKeys]).toEqual([["google", "g"]]);
  });

  test("is not in the default list of the verifier", () => {
    expect(loadConfig({ OPENROUTER_API_KEY: "o", LLM_MODELS })).toMatchObject({
      generatorModels: [OPENROUTER],
      verifierModels: [OPENROUTER],
      skippedModels: [{ model: GOOGLE, missing: "GEMINI_API_KEY" }],
    });
  });

  test.each([" ", "\n", "\r\n", "\t"])("a key does not include the %j around it", (space) => {
    const env = { OPENROUTER_API_KEY: `${space}o${space}`, GEMINI_API_KEY: space, LLM_MODELS };
    const config = loadConfig(env);
    expect([...config.apiKeys]).toEqual([["openrouter", "o"]]);
    expect(config.skippedModels).toEqual([{ model: GOOGLE, missing: "GEMINI_API_KEY" }]);
  });

  test("is no error without any key, because the app then uses the seed bank", () => {
    const config = loadConfig({ LLM_MODELS, VERIFIER_MODELS: GOOGLE });
    expect(config).toMatchObject({ generatorModels: [], verifierModels: [] });
    expect(config.skippedModels).toHaveLength(2);
  });

  test.each([
    [{ LLM_MODELS: GOOGLE }, "LLM_MODELS has no model"],
    [{ LLM_MODELS: OPENROUTER, VERIFIER_MODELS: GOOGLE }, "VERIFIER_MODELS has no model"],
  ])("is an error if no other model is in %j", (lists, message) => {
    const start = () => loadConfig({ OPENROUTER_API_KEY: "secret-value", ...lists });
    expect(start).toThrow(message);
    expect(start).toThrow(".env.example");
    expect(start).toThrow(`${GOOGLE} needs GEMINI_API_KEY.`);
    expect(start).not.toThrow("secret-value");
  });
});

test.each([
  [{ QUIZ_LENGTH: "9" }, "QUIZ_LENGTH"],
  [{ QUIZ_STRATEGY: "by_luck" }, "QUIZ_STRATEGY"],
  [{ PASS_THRESHOLD: "70" }, "PASS_THRESHOLD"],
  [{ DEFAULT_TIME_ZONE: "Mars/Base" }, "DEFAULT_TIME_ZONE needs an IANA name"],
  [{ OPS_TOKEN: "short" }, "OPS_TOKEN needs 16 characters or more"],
  [{ OPENROUTER_API_KEY: "key" }, "LLM_MODELS has no model of a provider with a key"],
  [{ GEMINI_API_KEY: "key" }, "The file .env.example has an example"],
  [{ LLM_MODELS: "gogle:gemini" }, '"gogle:gemini" is not <provider>:<model>'],
  [{ VERIFIER_MODELS: "gemini" }, "The providers are openrouter, google."],
])("the error names the wrong variable of %j", (env, name) => {
  expect(() => loadConfig(env)).toThrow(name);
});
