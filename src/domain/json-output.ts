import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

// Limits the work on output that is full of unbalanced braces.
const MAX_STARTS = 50;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Finds the JSON object in the generator output that matches the schema.
 * The output can have code fences, reasoning text or comments around the object. This is safe,
 * because each question passes the gates later. The verifier uses `parseExactJson`.
 * If two objects match and they are different, the answer is not clear. The first one can be
 * a draft that the model corrects later, so the output is not valid.
 */
export function parseJsonOutput<T>(output: string, schema: z.ZodType<T>): Parsed<T> {
  const text = removeReasoning(output);
  let found: { value: T } | undefined;
  let error = "The output contains no complete JSON object";
  let start = text.indexOf("{");

  for (let tries = 0; start !== -1; tries++) {
    if (tries === MAX_STARTS) return { ok: false, error: "The output contains too many braces" };
    const end = findClosingBrace(text, start);
    if (end === -1 && found) return { ok: false, error: "The output stops inside an object" };
    const json = end === -1 ? undefined : tryParse(text.slice(start, end + 1));
    if (json !== undefined) {
      const result = schema.safeParse(json);
      if (!result.success) error = z.prettifyError(result.error);
      else if (found && !isDeepStrictEqual(found.value, result.data)) {
        return { ok: false, error: "The output contains different JSON objects. Return one." };
      } else found = { value: result.data };
    }
    start = text.indexOf("{", json === undefined ? start + 1 : end);
  }
  return found ? { ok: true, value: found.value } : { ok: false, error };
}

// The reasoning before the answer. The opening tag can be missing, but it cannot come after other text.
const LEADING_REASONING =
  /^(?:(?:\s*<think(?:ing)?>)?(?:(?!<think(?:ing)?>)[\s\S])*?<\/think(?:ing)?>)+/i;

/**
 * Parses an output that must be one JSON object and nothing else, except code fences and reasoning
 * before the object. Any other text can take the answer back, so the output is then not valid.
 */
export function parseExactJson<T>(output: string, schema: z.ZodType<T>): Parsed<T> {
  const text = output.replace(LEADING_REASONING, "").replace(/```(?:json)?/gi, "");
  const json = tryParse(text);
  if (json === undefined) return { ok: false, error: "The output is not one JSON object" };
  const result = schema.safeParse(json);
  if (!result.success) return { ok: false, error: z.prettifyError(result.error) };
  // `JSON.parse` keeps only the last value of a key that occurs two times.
  if (countKeys(text) !== countKeys(JSON.stringify(json))) {
    return { ok: false, error: "A key occurs two times in one object" };
  }
  return { ok: true, value: result.data };
}

/**
 * In a valid JSON text, a string before a colon is a key. The pattern also matches each other string, so
 * the search never starts again inside a string. That needs quadratic time on many quotation marks.
 */
function countKeys(json: string): number {
  const strings = json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(?<colon>\s*:)?/g);
  return [...strings].filter(({ groups }) => groups!.colon !== undefined).length;
}

/** Some models write their reasoning into the text, and some omit the opening or closing tag. */
function removeReasoning(output: string): string {
  return output
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/^[\s\S]*<\/think(?:ing)?>/i, "")
    .replace(/<think(?:ing)?>[\s\S]*$/i, "");
}

function findClosingBrace(text: string, start: number): number {
  let depth = 0;
  let insideString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (insideString) {
      if (char === "\\") i++;
      else if (char === '"') insideString = false;
    } else if (char === '"') insideString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return i;
  }
  return -1;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
