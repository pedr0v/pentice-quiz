import { z } from "zod";

// Limits the work on output that is full of unbalanced braces.
const MAX_STARTS = 50;

/**
 * Finds the first JSON object in the LLM output that matches the schema.
 * The output can have code fences, reasoning text or comments around the object.
 */
export function parseJsonOutput<T>(
  output: string,
  schema: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; error: string } {
  let error = "The output contains no complete JSON object";
  let start = output.indexOf("{");

  for (let tries = 0; start !== -1 && tries < MAX_STARTS; tries++) {
    const end = findClosingBrace(output, start);
    const json = end === -1 ? undefined : tryParse(output.slice(start, end + 1));
    if (json !== undefined) {
      const result = schema.safeParse(json);
      if (result.success) return { ok: true, value: result.data };
      error = z.prettifyError(result.error);
    }
    start = output.indexOf("{", json === undefined ? start + 1 : end);
  }
  return { ok: false, error };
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
