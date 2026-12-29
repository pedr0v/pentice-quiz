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
const CLOCK = /\d{1,2}:\d{2}/g;
const NUMBER = String.raw`\d+(?:,\d{3})*(?:\.\d+)?`;
const MONEY = new RegExp(String.raw`([$€£])\s?(${NUMBER})|(${NUMBER})\s?(dollars?|euros?)\b`, "g");
const PLAIN = new RegExp(NUMBER, "g");

function wordsToDigits(text: string): string {
  return text
    .replace(/\bno one\b/g, "nobody") // This "one" is not a number.
    .replace(/\b(?:12 |twelve )?noon\b/g, "12:00 pm")
    .replace(/\b(?:12 |twelve )?midnight\b/g, "12:00 am")
    .replace(TENS_NUMBER, (_, tens: string, unit?: string) =>
      String((TENS.indexOf(tens) + 2) * 10 + (unit ? SMALL_NUMBERS.indexOf(unit) : 0)),
    )
    .replace(SMALL_NUMBER, (word) => String(SMALL_NUMBERS.indexOf(word)))
    .replace(/\b(\d+) hundred\b/g, (_, count: string) => String(Number(count) * 100))
    .replace(/\b(\d+) thousand\b/g, (_, count: string) => String(Number(count) * 1000));
}

/** "1,200.0" and "1200" are the same number. */
function canonical(number: string): string {
  return String(Number(number.replaceAll(",", "")));
}

/**
 * Extracts each number of the text as a typed token: "10:00 pm", "$40" or "8".
 * The type is part of the token, so "$8" does not match "8 parking spots".
 */
export function extractNumberTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  // Each step removes its matches, so "10:00 pm" does not also give the plain number 10.
  const take = (rest: string, pattern: RegExp, toToken: (match: string[]) => string) =>
    rest.replace(pattern, (...match: string[]) => {
      tokens.add(toToken(match));
      return " ";
    });

  let rest = wordsToDigits(normalizeText(text));
  rest = take(rest, TIME, ([, hour, minute, half]) => `${Number(hour)}:${minute ?? "00"} ${half}m`);
  rest = take(rest, CLOCK, ([clock]) => clock!);
  rest = take(rest, MONEY, ([, symbol, amount, amountBeforeWord, word]) =>
    symbol
      ? `${symbol}${canonical(amount!)}`
      : `${word!.startsWith("euro") ? "€" : "$"}${canonical(amountBeforeWord!)}`,
  );
  take(rest, PLAIN, ([number]) => canonical(number!));
  return tokens;
}

/** The number tokens of the claim that do not occur in the evidence. */
export function unsupportedNumbers(claim: string, evidence: readonly string[]): string[] {
  const supported = new Set(evidence.flatMap((quote) => [...extractNumberTokens(quote)]));
  return [...extractNumberTokens(claim)].filter((token) => !supported.has(token));
}
