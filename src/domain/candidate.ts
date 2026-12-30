import { z } from "zod";
import { OPTION_COUNT } from "./scoring.ts";
import { canonicalText } from "./numbers.ts";

const allDistinct = (values: readonly unknown[]) => new Set(values).size === values.length;
/** "2 m", "2.0 m" and "two m" are one answer. */
const answerKey = (option: string) =>
  canonicalText(option).replace(/\d+\.\d+/g, (number) => String(Number(number)));

// The app shuffles the options, so an option must not refer to the other options.
const REFERS_TO_OPTIONS = [
  /^(all|none|both|neither|any|some) of (the (above|below|options|answers|others)|these|those|them)\b/i,
  /\bthe (above|below)\b/i,
  /^(all|none|any|both)( the)? (above|below)\b/i,
  /^(all|both) the others\b/i,
  /^(all|none|both|neither) (apply|applies)\b/i,
  /^(all|none|both)( of)?( the| these| those)? (options|answers|choices|statements)\b/i,
  /^(every|each|any|no)( one)?( of the)? (option|answer|choice|statement)s?\b/i,
  /^(all |any )?(the )?(first|last|other)( one| two| three| [1-3])? (option|answer|choice|statement)s?\b/i,
  /^(all|none|both|neither) (are|is) (correct|true|right|wrong|false)\b/i,
  /\b(option|answer|choice|statement)s? [b-d]\b/i,
  /\b(option|choice|statement)s? ([1-4]|one|two|three|four)\b/i,
  // "Answer a" is a reference, but "Answer a written warning" and "Answer 2 questions" are not.
  /\b(option|answer|choice|statement)s? (a|[1-4]|one|two|three|four)(?=$|[^\w\s]|\s+(&|(and|or|nor|to|is|are)\b))/i,
  /^(both|neither|either|only) ([a-d]|[1-4]|one|two|three|four) (and|or|nor) ([a-d]|[1-4]|one|two|three|four)$/i,
  /^[a-d](, ?[a-d])*,? (and|or|&) [a-d]$/i,
  // "1 or 2" can be an amount.
  /^([1-4]|one|two|three|four)(, ?([1-4]|one|two|three|four))*,? (and|&) ([1-4]|one|two|three|four)$/i,
];
// The verifier reads the prompt and the options as one line each. A line break could add an option.
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;
const isOneLine = (text: string) => !LINE_BREAK.test(text);
const SPEAKS_ABOUT_ANSWER = /\bcorrect (answer|option|choice)s?\b/i;

/** One question as the generator writes it. `correct` holds indices into `options`. */
export const candidateSchema = z.object({
  section: z.string().trim().min(1),
  prompt: z
    .string()
    .trim()
    .min(10)
    .max(300)
    .refine(isOneLine, "The prompt must be one line")
    .refine((prompt) => !SPEAKS_ABOUT_ANSWER.test(prompt), "The prompt must not name an answer"),
  options: z
    .array(z.string().trim().min(1).max(200).refine(isOneLine, "An option must be one line"))
    .length(OPTION_COUNT)
    .refine((options) => allDistinct(options.map(answerKey)), "The options must be distinct")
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
