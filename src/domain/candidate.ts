import { z } from "zod";
import { OPTION_COUNT } from "./scoring.ts";
import { canonicalText } from "./numbers.ts";

const allDistinct = (values: readonly unknown[]) => new Set(values).size === values.length;

// The app shuffles the options, so an option must not refer to the other options.
const REFERS_TO_OPTIONS = [
  /^(all|none|both|neither|any|some) of (the (above|below|options|answers)|these|those|them)\b/i,
  /\bthe (above|below)\b/i,
  /^(all|none|both)( of)?( the| these| those)? (options|answers|choices|statements)\b/i,
  /^(every|each|any|no)( one)?( of the)? (option|answer|choice|statement)s?\b/i,
  /^(the )?(first|last|other)( one| two| three| [1-3])? (option|answer|choice|statement)s?\b/i,
  /^(all|none|both|neither) (are|is) (correct|true|right|wrong|false)\b/i,
  /\b(option|answer|choice|statement)s? ([a-d]|[1-4]|one|two|three|four)\b/i,
  /^(both|neither|either|only) ([a-d]|[1-4]|one|two|three|four) (and|or|nor) ([a-d]|[1-4]|one|two|three|four)$/i,
  /^[A-D](, ?[A-D])*,? (and|or|&) [A-D]$/,
];
const SPEAKS_ABOUT_ANSWER = /\bcorrect (answer|option|choice)s?\b/i;

/** One question as the generator writes it. `correct` holds indices into `options`. */
export const candidateSchema = z.object({
  section: z.string().trim().min(1),
  prompt: z
    .string()
    .trim()
    .min(10)
    .max(300)
    .refine((prompt) => !SPEAKS_ABOUT_ANSWER.test(prompt), "The prompt must not name an answer"),
  options: z
    .array(z.string().trim().min(1).max(200))
    .length(OPTION_COUNT)
    .refine((options) => allDistinct(options.map(canonicalText)), "The options must be distinct")
    .refine(
      (options) =>
        !options.some((option) => REFERS_TO_OPTIONS.some((pattern) => pattern.test(option))),
      "An option must not refer to the other options",
    ),
  correct: z
    .array(
      z
        .int()
        .min(0)
        .max(OPTION_COUNT - 1),
    )
    .min(1)
    .max(OPTION_COUNT - 1)
    .refine(allDistinct, "The correct indices must be distinct"),
  quotes: z.array(z.string().trim().min(1).max(600)).min(1).max(3),
});

export type Candidate = z.infer<typeof candidateSchema>;

/** The questions stay unknown here. The app validates each one on its own. */
export const envelopeSchema = z.object({ questions: z.array(z.unknown()).min(1) });
