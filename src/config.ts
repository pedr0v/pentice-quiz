import { z } from "zod";
import { STRATEGY_NAMES } from "./generation/strategies.ts";

const commaList = z
  .string()
  .default("")
  .transform((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== ""),
  );

const configSchema = z
  .object({
    HOST: z.string().optional(),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    DATABASE_PATH: z.string().default("./data/quiz.db"),
    PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
    INVITE_TTL_DAYS: z.coerce.number().positive().default(30),

    HOUSE_RULES_URLS: commaList,
    SOURCE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    REFRESH_INTERVAL_MINUTES: z.coerce.number().positive().default(60),
    ALLOW_PRIVATE_URLS: z.stringbool().default(false),

    OPENROUTER_API_KEY: z.string().optional(),
    LLM_MODELS: commaList,
    VERIFIER_MODELS: commaList,
    LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    VERIFIER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
    LLM_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(3500),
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
  })
  .refine((env) => env.OPENROUTER_API_KEY === undefined || env.LLM_MODELS.length > 0, {
    path: ["LLM_MODELS"],
    message:
      "OPENROUTER_API_KEY needs at least one model. Set LLM_MODELS, for example to the list in .env.example. " +
      "For the eval, you can also run: npm run eval -- <model>",
  });

export type Config = ReturnType<typeof loadConfig>;

/** Reads the environment variables. Throws an error that names each wrong variable. */
export function loadConfig(env: Record<string, string | undefined>) {
  // An empty line in .env means "not set".
  const entries = Object.entries(env).filter(([, value]) => value !== undefined && value !== "");
  const parsed = configSchema.safeParse(Object.fromEntries(entries));
  if (!parsed.success) throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  const values = parsed.data;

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
    houseRulesUrls: values.HOUSE_RULES_URLS,
    source: { timeoutMs: values.SOURCE_TIMEOUT_MS, allowPrivateUrls: values.ALLOW_PRIVATE_URLS },
    refreshIntervalMinutes: values.REFRESH_INTERVAL_MINUTES,
    openRouterApiKey: values.OPENROUTER_API_KEY,
    generatorModels: values.LLM_MODELS,
    // In reverse order, the verifier prefers another model than the generator.
    verifierModels:
      values.VERIFIER_MODELS.length > 0 ? values.VERIFIER_MODELS : values.LLM_MODELS.toReversed(),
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
