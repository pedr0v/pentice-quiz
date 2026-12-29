import type { Context } from "hono";
import { z } from "zod";
import { OPTION_IDS } from "../domain/question.ts";
import { RULE_CHANGED } from "../db/questions.ts";
import { STRATEGY_NAMES } from "../generation/strategies.ts";
import { AppError } from "../errors.ts";

/** Validates a value from the request. Throws a 400 error that names each wrong field. */
export function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new AppError(400, "invalid_request", "The request is not valid.", {
    details: result.error.issues.map(({ path, message }) => ({ path: path.join("."), message })),
  });
}

export async function parseBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const text = await c.req.text();
  let body: unknown = {}; // An absent body is an empty object.
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch (cause) {
      throw new AppError(400, "invalid_json", "The body is not valid JSON.", { cause });
    }
  }
  return parseInput(schema, body);
}

/** The token of `Authorization: Bearer <token>`. */
export function bearerToken(c: Context): string | null {
  return /^Bearer (\S+)$/i.exec(c.req.header("Authorization") ?? "")?.[1] ?? null;
}

export const uuidSchema = z.uuid();
export const slugSchema = z.string().regex(/^[a-z0-9-]{1,100}$/, "Not a building slug");
export const idSchema = z.coerce.number().int().positive();
export const positionSchema = z.coerce.number().int().min(0);

export const createAttemptSchema = z.strictObject({
  retake: z.boolean().default(false),
  strategy: z.enum(STRATEGY_NAMES).optional(),
});

export const answerSchema = z.strictObject({
  optionIds: z
    .array(z.enum(OPTION_IDS))
    .min(1)
    .max(OPTION_IDS.length)
    .refine((ids) => new Set(ids).size === ids.length, "The option IDs must be distinct"),
});

export const registerBuildingSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(2000),
});

export const missedQuestionsSchema = z.strictObject({
  firstAttemptsOnly: z.stringbool().default(true),
});

export const generationSchema = z.strictObject({ strategy: z.enum(STRATEGY_NAMES) });

export const listJobsSchema = z.strictObject({
  status: z.enum(["queued", "running", "succeeded", "failed"]).optional(),
  building: slugSchema.optional(),
});

export const retireQuestionSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(3)
    .max(500)
    .refine((reason) => reason !== RULE_CHANGED, "This reason is reserved for the app"),
});

export const createInviteSchema = z.strictObject({
  guestRef: z
    .string()
    .regex(/^[A-Za-z0-9_-]{3,64}$/, "Use 3 to 64 letters, digits, - or _")
    .transform((value) => value.toUpperCase()),
  expiresAt: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .optional(),
});
