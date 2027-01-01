import type { Context } from "hono";
import { z } from "zod";
import { isTimeZone } from "../domain/calendar.ts";
import { OPTION_IDS } from "../domain/question.ts";
import { RULE_CHANGED } from "../db/questions.ts";
import { GUEST_CURSOR } from "../operations/guest-results.ts";
import { STRATEGY_NAMES } from "../generation/strategies.ts";
import { AppError } from "../errors.ts";
import { MAX_SECTION_TEXT } from "../domain/rule-changes.ts";
import { AUDIENCES, FACT_VALUES } from "../rule-updates/contract.ts";

/** Validates a value from the request. Throws a 400 error that names each wrong field. */
export function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const { issues } = result.error;
  // The pages show only the message, so it must name the problem.
  const message = ["The request is not valid.", ...issues.map((issue) => issue.message)].join(" ");
  throw new AppError(400, "invalid_request", message, {
    details: issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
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

export const sourceSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(2000),
});

const timeZoneField = z
  .string()
  .max(100)
  .refine(isTimeZone, "The time zone needs an IANA name, such as America/Chicago.");

export const registerBuildingSchema = sourceSchema.extend({ timeZone: timeZoneField.optional() });
export const timeZoneSchema = z.strictObject({ timeZone: timeZoneField });

export const missedQuestionsSchema = z.strictObject({
  firstAttemptsOnly: z.stringbool().default(true),
});

const MAX_PAGE_LENGTH = 100;
const pageLimitSchema = z.coerce.number().int().min(1).max(MAX_PAGE_LENGTH).default(25);
export const guestPageSchema = z.strictObject({
  limit: pageLimitSchema,
  cursor: z.string().regex(GUEST_CURSOR, "The cursor is not from this list.").optional(),
});

export const runPageSchema = z.strictObject({
  limit: pageLimitSchema,
  cursor: idSchema.optional(),
});

export const generationSchema = z.strictObject({ strategy: z.enum(STRATEGY_NAMES) });

export const listJobsSchema = z.strictObject({
  status: z.enum(["queued", "running", "succeeded", "failed"]).optional(),
  building: slugSchema.optional(),
});

const REASON_LENGTH = "The reason needs 3 to 500 characters.";
export const retireQuestionSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(3, REASON_LENGTH)
    .max(500, REASON_LENGTH)
    .refine(
      (reason) => reason !== RULE_CHANGED,
      `The app uses "${RULE_CHANGED}" itself. Write another reason.`,
    ),
});

export const guestRefSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{3,64}$/, "The booking code needs 3 to 64 letters, digits, - or _.")
  .transform((value) => value.toUpperCase());

// Null clears the date. A field that the call leaves out keeps its stored value.
const dateField = z.iso
  .date("A date needs the form YYYY-MM-DD, and the day must be in the calendar.")
  .nullable()
  .optional();
const factField = z.enum(FACT_VALUES).optional();
export const bookingSchema = z.strictObject({
  arrivalDate: dateField,
  departureDate: dateField,
  hasCar: factField,
  hasPet: factField,
  hasChildren: factField,
});

export const createInviteSchema = bookingSchema.extend({
  guestRef: guestRefSchema,
  expiresAt: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .optional(),
});

/** A SHA-256 in hexadecimal: the key of a rule, or the fingerprint of a list of changes. */
const hashField = z.string().regex(/^[0-9a-f]{64}$/, "Not a SHA-256 in lower case.");

export const audienceDecisionsSchema = z.strictObject({
  decisions: z
    .array(
      z.strictObject({
        ruleKey: hashField,
        audience: z.enum(AUDIENCES),
        section: z.string().max(MAX_SECTION_TEXT).optional(),
      }),
    )
    .min(1, "The list needs one decision or more."),
});

export const createHandoffSchema = z.strictObject({
  guestRef: guestRefSchema,
  fingerprint: hashField,
});

export const seenChangesSchema = z.strictObject({ fingerprint: hashField });
