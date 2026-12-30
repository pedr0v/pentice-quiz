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

/**
 * Prepares text for comparison, so that Markdown marks, line wraps and typographic
 * characters do not hide a match between a quote and the house rules.
 */
export function normalizeText(text: string): string {
  const plain = text
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-");
  return stripMarkdown(plain).toLowerCase();
}
