/** Removes the Markdown marks and the line wraps. The words and the letter case stay the same. */
export function stripMarkdown(text: string): string {
  return text
    .replace(/^[ \t]*(?:[-*+][ \t]+|•[ \t]*)/gm, "") // bullet marks
    .replace(/[*`]/g, "") // emphasis and code marks
    // Emphasis underscores, not the ones inside a word such as Guest_Wifi.
    .replace(/_+/g, (marks, offset: number, whole: string) => {
      const isInsideWord =
        /\w/.test(whole[offset - 1] ?? "") && /\w/.test(whole[offset + marks.length] ?? "");
      return isInsideWord ? marks : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** Makes one line with a limit from a text that is not trusted. It goes to the log, the database and the desk. */
export function toLine(text: string, maxLength: number): string {
  // \p{C} also has the control characters that can change the terminal.
  const line = text.replace(/[\s\p{C}]+/gu, " ").trim();
  if (line.length <= maxLength) return line;
  // The cut can divide an emoji, and one half of it is no valid text.
  return `${line.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/**
 * Prepares text for comparison, so that Markdown marks, line wraps and typographic
 * characters do not hide a match between a quote and the house rules.
 */
export function normalizeText(text: string): string {
  const plain = text
    .normalize("NFKC")
    // The zero-width characters come from web pages, and a person cannot see them.
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-");
  return stripMarkdown(plain).toLowerCase();
}
