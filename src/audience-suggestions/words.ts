import { normalizeText } from "../domain/text.ts";
import type { Subject } from "../rule-updates/contract.ts";

/** Finds complete words only, so "card" is not "car" and "carpet" is not "pet". */
const words = (...patterns: string[]) =>
  new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${patterns.join("|")})(?![\p{L}\p{N}])`, "u");

/**
 * The words of each subject, in lower case. A long list is safe: a word alone suggests nothing, it
 * only permits the answer of the model.
 */
const SUBJECT_WORDS: Record<Subject, RegExp> = {
  car: words(
    "cars?",
    "automobiles?",
    "vehicles?",
    "motorcycles?",
    "motorbikes?",
    "vans?",
    "trucks?",
    "trailers?",
    "campers?",
    "motorhomes?",
    "rvs?",
    "park(?:s|ed|ing)?",
    "garages?",
    "driveways?",
    "carports?",
    "tow(?:s|ed|ing)?",
    "(?:license|licence|number) plates?",
  ),
  pet: words("pets?", "animals?", "dogs?", "cats?", "pupp(?:y|ies)", "kittens?", "leash(?:es|ed)?"),
  children: words(
    "child(?:ren)?",
    "kids?",
    "bab(?:y|ies)",
    "infants?",
    "toddlers?",
    "teenagers?",
    "minors?",
    "strollers?",
    "cribs?",
    // An age from 1 to 21, for example "under 12", "under the age of 18" and "under-18s".
    String.raw`(?:under|below|younger than)[ -](?:the age of |age )?(?:[1-9]|1\d|2[01])s?`,
  ),
};

/** True if the text of the rule or the heading of its section has a word of the subject. */
export function hasSubjectWord(
  subject: Subject,
  { section, text }: { section: string; text: string },
): boolean {
  return [section, text].some((part) => SUBJECT_WORDS[subject].test(normalizeText(part)));
}
