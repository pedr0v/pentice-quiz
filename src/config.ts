import { z } from "zod";
import { DEFAULT_TIME_ZONE, isTimeZone } from "./domain/calendar.ts";
import { STRATEGY_NAMES } from "./generation/strategies.ts";
import { PROVIDERS, splitModelId, toModelId } from "./llm/providers.ts";

const commaList = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== ""),
  );

const modelList = commaList.transform((entries, context) =>
  entries.flatMap((entry) => {
    const id = toModelId(entry);
    if (id !== null) return id;
    context.addIssue({
      code: "custom",
      message:
        `"${entry}" is not <provider>:<model>. The providers are ` +
        `${PROVIDERS.map(({ name }) => name).join(", ")}. Only an OpenRouter model with a vendor, ` +
        "such as vendor/model, can omit the provider.",
    });
    return [];
  }),
);

const configSchema = z.object({
  HOST: z.string().optional(),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATABASE_PATH: z.string().default("./data/quiz.db"),
  PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
  INVITE_TTL_DAYS: z.coerce.number().positive().default(30),
  DEFAULT_TIME_ZONE: z
    .string()
    .refine(isTimeZone, "DEFAULT_TIME_ZONE needs an IANA name, such as America/Chicago")
    .default(DEFAULT_TIME_ZONE),

  HOUSE_RULES_URLS: commaList,
  SOURCE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  REFRESH_INTERVAL_MINUTES: z.coerce.number().positive().default(60),
  ALLOW_PRIVATE_URLS: z.stringbool().default(false),

  LLM_MODELS: modelList,
  VERIFIER_MODELS: modelList,
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  VERIFIER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // Without a value, each provider has its own interval, in src/llm/providers.ts.
  LLM_MIN_INTERVAL_MS: z.coerce.number().int().min(0).optional(),
  // One batch needs 9 calls: one for the generator and 8 for the verifier.
  LLM_MAX_CALLS_PER_RUN: z.coerce.number().int().min(10).default(100),
  GENERATION_COOLDOWN_HOURS: z.coerce.number().min(0).default(6),
  EMPTY_BANK_COOLDOWN_MINUTES: z.coerce.number().min(1).default(60),

  LANGFUSE_PUBLIC_KEY: z.string().optional(),
  LANGFUSE_SECRET_KEY: z.string().optional(),
  LANGFUSE_BASE_URL: z.url({ protocol: /^https?$/ }).default("https://cloud.langfuse.com"),

  EVAL_MIN_CATCH_RATE: z.coerce.number().min(0).max(1).optional(),
  EVAL_MAX_FALSE_REJECTION: z.coerce.number().min(0).max(1).optional(),
  EVAL_MAX_UNANSWERED_RATE: z.coerce.number().min(0).max(1).optional(),

  OPS_TOKEN: z
    .string()
    .min(16, "OPS_TOKEN needs 16 characters or more, because a person can guess a short token")
    .optional(),

  PASS_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
  MAX_ATTEMPTS: z.coerce.number().int().min(1).default(3),
  QUIZ_STRATEGY: z.enum(STRATEGY_NAMES).default("by_section"),
  QUIZ_LENGTH: z.coerce.number().int().min(5).max(8).default(6),
  ATTEMPT_TTL_HOURS: z.coerce.number().positive().default(72),
  MISSED_MIN_ANSWERS: z.coerce.number().int().min(1).default(5),
});

export type Config = ReturnType<typeof loadConfig>;

/** Reads the environment variables. Throws an error that names each wrong variable. */
export function loadConfig(env: Record<string, string | undefined>) {
  // An empty line in .env means "not set". Zod reads a space as the number 0.
  const entries = Object.entries(env).filter(
    ([, value]) => value !== undefined && value.trim() !== "",
  );
  const parsed = configSchema.safeParse(Object.fromEntries(entries));
  if (!parsed.success) throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  const values = parsed.data;
  const models = selectModels(new Map(entries as [string, string][]), values);

  return {
    /** Undefined means all addresses of the machine. A container needs this. */
    host: values.HOST,
    port: values.PORT,
    databasePath: values.DATABASE_PATH,
    publicBaseUrl: (values.PUBLIC_BASE_URL ?? `http://localhost:${values.PORT}`).replace(
      /\/+$/,
      "",
    ),
    inviteTtlDays: values.INVITE_TTL_DAYS,
    /** The time zone of a new building. Operations can change it for one building. */
    defaultTimeZone: values.DEFAULT_TIME_ZONE,
    houseRulesUrls: values.HOUSE_RULES_URLS,
    source: { timeoutMs: values.SOURCE_TIMEOUT_MS, allowPrivateUrls: values.ALLOW_PRIVATE_URLS },
    refreshIntervalMinutes: values.REFRESH_INTERVAL_MINUTES,
    ...models,
    llmTimeoutMs: values.LLM_TIMEOUT_MS,
    verifierTimeoutMs: values.VERIFIER_TIMEOUT_MS,
    llmMinIntervalMs: values.LLM_MIN_INTERVAL_MS,
    maxLlmCallsPerRun: values.LLM_MAX_CALLS_PER_RUN,
    generationCooldownHours: values.GENERATION_COOLDOWN_HOURS,
    emptyBankCooldownMinutes: values.EMPTY_BANK_COOLDOWN_MINUTES,
    langfuse:
      values.LANGFUSE_PUBLIC_KEY !== undefined && values.LANGFUSE_SECRET_KEY !== undefined
        ? {
            publicKey: values.LANGFUSE_PUBLIC_KEY,
            secretKey: values.LANGFUSE_SECRET_KEY,
            baseUrl: values.LANGFUSE_BASE_URL.replace(/\/+$/, ""),
          }
        : null,
    evalLimits: {
      minCatchRate: values.EVAL_MIN_CATCH_RATE,
      maxFalseRejection: values.EVAL_MAX_FALSE_REJECTION,
      maxUnansweredRate: values.EVAL_MAX_UNANSWERED_RATE,
    },
    opsToken: values.OPS_TOKEN,
    quiz: {
      passThreshold: values.PASS_THRESHOLD,
      maxAttempts: values.MAX_ATTEMPTS,
      strategy: values.QUIZ_STRATEGY,
      quizLength: values.QUIZ_LENGTH,
      attemptTtlHours: values.ATTEMPT_TTL_HOURS,
      missedMinAnswers: values.MISSED_MIN_ANSWERS,
    },
  };
}

type ModelLists = Pick<z.output<typeof configSchema>, "LLM_MODELS" | "VERIFIER_MODELS">;

/** Leaves out each model whose provider has no key. Without any key, both lists are empty. */
function selectModels(env: ReadonlyMap<string, string>, lists: ModelLists) {
  const apiKeys = new Map(
    PROVIDERS.flatMap(({ name, keyVariable }) => {
      // `fetch` removes the spaces and the line ends around a header value. A provider can then
      // repeat a key that is not equal to the value here, and the mask would not find it.
      const key = env.get(keyVariable)?.trim();
      return key ? [[name, key] as const] : [];
    }),
  );
  const hasKey = (id: string) => apiKeys.has(splitModelId(id).provider);
  const generatorModels = lists.LLM_MODELS.filter(hasKey);
  const isDefault = lists.VERIFIER_MODELS.length === 0;
  // In reverse order, the verifier prefers another model than the generator.
  const verifierModels = isDefault
    ? generatorModels.toReversed()
    : lists.VERIFIER_MODELS.filter(hasKey);
  const skippedModels = [...new Set([...lists.LLM_MODELS, ...lists.VERIFIER_MODELS])]
    .filter((id) => !hasKey(id))
    .map((model) => {
      const { provider } = splitModelId(model);
      return { model, missing: PROVIDERS.find(({ name }) => name === provider)!.keyVariable };
    });

  // Without a verifier, the app would pay for questions that it cannot accept.
  for (const [variable, usable] of [
    ["LLM_MODELS", generatorModels],
    ["VERIFIER_MODELS", verifierModels],
  ] as const) {
    if (apiKeys.size === 0 || usable.length > 0) continue;
    const reasons = skippedModels.map(({ model, missing }) => `\n${model} needs ${missing}.`);
    throw new Error(
      `Invalid configuration:\n${variable} has no model of a provider with a key. Set the key or ` +
        "the list. The file .env.example has an example of both. For the eval, you can also run: " +
        `npm run eval -- <provider>:<model>${reasons.join("")}`,
    );
  }
  /** `apiKeys` has the provider name and its key. */
  return { apiKeys, generatorModels, verifierModels, skippedModels };
}
