import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";

const example = parseEnv(
  readFileSync(new URL("../.env.example", import.meta.url), "utf8"),
) as Record<string, string>;

test("the example file is a valid configuration without secrets", () => {
  const config = loadConfig(example);
  expect(config.openRouterApiKey).toBeUndefined();
  expect(config.opsToken).toBeUndefined();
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
    ...rest
  } = loadConfig(example);
  expect(loadConfig({})).toMatchObject(rest);
});

test("the deployment uses the models of the example file", () => {
  const fly = readFileSync(new URL("../fly.toml", import.meta.url), "utf8");
  expect(fly).toContain(`LLM_MODELS = "${example.LLM_MODELS}"`);
});

test("the verifier uses the generator models in reverse order by default", () => {
  expect(loadConfig({ LLM_MODELS: "a, b,c" }).verifierModels).toEqual(["c", "b", "a"]);
  expect(loadConfig({ LLM_MODELS: "a,b", VERIFIER_MODELS: "d" }).verifierModels).toEqual(["d"]);
});

test.each([
  [{ QUIZ_LENGTH: "9" }, "QUIZ_LENGTH"],
  [{ QUIZ_STRATEGY: "by_luck" }, "QUIZ_STRATEGY"],
  [{ PASS_THRESHOLD: "70" }, "PASS_THRESHOLD"],
  [{ OPS_TOKEN: "short" }, "OPS_TOKEN needs 16 characters or more"],
  [{ OPENROUTER_API_KEY: "key" }, "Set LLM_MODELS, for example to the list in .env.example"],
])("the error names the wrong variable of %j", (env, name) => {
  expect(() => loadConfig(env)).toThrow(name);
});
