import { normalizeText } from "./text.ts";

const SMALL_NUMBERS = (
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen " +
  "fifteen sixteen seventeen eighteen nineteen"
).split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");

const SMALL_NUMBER = new RegExp(`\\b(${SMALL_NUMBERS.join("|")})\\b`, "g");
const TENS_NUMBER = new RegExp(
  `\\b(${TENS.join("|")})(?:[- ](${SMALL_NUMBERS.slice(1, 10).join("|")}))?\\b`,
  "g",
);

const TIME = /(\d{1,2})(?::(\d{2}))?\s?([ap])\.?m\b\.?/g;
const CLOCK = /\b(\d{1,2}):(\d{2})\b(?! [ap]m)/g;
const TIME_TOKEN = /\d{1,2}:\d{2}(?: [ap]m)?/g;
// The lookbehind stops a new match at each digit, which needs quadratic time on a long number.
const NUMBER = String.raw`(?<!\d)\d+(?:\.\d+)?`;
const THOUSANDS_COMMA = /(?<=\d),(?=\d{3}(?!\d))/g;
const MONEY = new RegExp(String.raw`([$€£])\s?(${NUMBER})|(${NUMBER})\s?(dollars?|euros?)\b`, "g");
// "B1", "2B" and "3rd" are names with a digit. "15kg" and "24h" are a number with its unit.
const UNIT = "(?:kg|g|lbs?|km|cm|m|ft|h|hrs?|mins?)";
const NAME_WITH_DIGIT = new RegExp(
  String.raw`(?<![\p{L}\d])(?!\d+${UNIT}(?![\p{L}\d]))(?=\p{L}*\d)(?=\d*\p{L})[\p{L}\d]+`,
  "gu",
);
const PLAIN = new RegExp(NUMBER, "g");

function wordsToDigits(text: string): string {
  return text
    // These two "one" are not a number.
    .replace(/\bno one\b/g, "nobody")
    .replace(/\bone of\b/g, "some of")
    .replace(/\b(?:12 |twelve )?noon\b/g, "12:00 pm")
    .replace(/\b(?:12 |twelve )?midnight\b/g, "12:00 am")
    .replace(TENS_NUMBER, (_, tens: string, unit?: string) =>
      String((TENS.indexOf(tens) + 2) * 10 + (unit ? SMALL_NUMBERS.indexOf(unit) : 0)),
    )
    .replace(SMALL_NUMBER, (word) => String(SMALL_NUMBERS.indexOf(word)))
    .replace(/\b(\d+) hundred\b/g, (_, count: string) => String(Number(count) * 100))
    .replace(/\b(\d+) thousand\b/g, (_, count: string) => String(Number(count) * 1000));
}

/** Gives each time one form: "4 p.m.", "4 PM" and "16:00" become "4:00 pm". */
function canonicalTimes(text: string): string {
  return text
    .replace(
      TIME,
      (_, hour: string, minute: string | undefined, half: string) =>
        `${Number(hour)}:${minute ?? "00"} ${half}m`,
    )
    .replace(CLOCK, (clock, hour: string, minute: string) => {
      const value = Number(hour);
      // From 1:00 to 12:59, a time without "am" or "pm" is not clear.
      if (value > 23 || (value >= 1 && value <= 12)) return clock;
      return value === 0 ? `12:${minute} am` : `${value - 12}:${minute} pm`;
    });
}

/** Two texts with the same numbers and times in another notation have the same canonical text. */
export function canonicalText(text: string): string {
  return canonicalTimes(wordsToDigits(normalizeText(text).replace(THOUSANDS_COMMA, "")));
}

/** "1200.0" and "1200" are the same number. */
function canonical(number: string): string {
  return String(Number(number));
}

/**
 * Extracts each number of the text as a typed token: "10:00 pm", "$40", "8" or "b1".
 * The type is part of the token, so "$8" and "level B8" do not match "8 parking spots".
 */
export function extractNumberTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  // Each step removes its matches, so "10:00 pm" does not also give the plain number 10.
  const take = (rest: string, pattern: RegExp, toToken: (match: string[]) => string) =>
    rest.replace(pattern, (...match: string[]) => {
      tokens.add(toToken(match));
      return " ";
    });

  let rest = canonicalText(text);
  rest = take(rest, TIME_TOKEN, ([time]) => time!);
  rest = take(rest, MONEY, ([, symbol, amount, amountBeforeWord, word]) =>
    symbol
      ? `${symbol}${canonical(amount!)}`
      : `${word!.startsWith("euro") ? "€" : "$"}${canonical(amountBeforeWord!)}`,
  );
  rest = take(rest, NAME_WITH_DIGIT, ([name]) => name!);
  take(rest, PLAIN, ([number]) => canonical(number!));
  return tokens;
}

/** The number tokens of the claim that do not occur in the evidence. */
export function unsupportedNumbers(claim: string, evidence: readonly string[]): string[] {
  const supported = new Set(evidence.flatMap((quote) => [...extractNumberTokens(quote)]));
  return [...extractNumberTokens(claim)].filter((token) => !supported.has(token));
}
