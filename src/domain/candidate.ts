import { z } from "zod";
import { OPTION_COUNT } from "./scoring.ts";
import { normalizeText } from "./text.ts";

const allDistinct = (values: readonly unknown[]) => new Set(values).size === values.length;

// The app shuffles the options, so an option must not refer to the other options.
const REFERS_TO_OPTIONS = /^(all|none|both|neither|any) of (the above|the below|these|them)\b/i;

/** One question as the generator writes it. `correct` holds indices into `options`. */
export const candidateSchema = z.object({
  section: z.string().trim().min(1),
  prompt: z.string().trim().min(10).max(300),
  options: z
    .array(z.string().trim().min(1).max(200))
    .length(OPTION_COUNT)
    .refine((options) => allDistinct(options.map(normalizeText)), "The options must be distinct")
    .refine(
      (options) => !options.some((option) => REFERS_TO_OPTIONS.test(option)),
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
