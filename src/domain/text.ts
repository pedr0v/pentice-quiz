/**
 * Prepares text for comparison, so that Markdown marks, line wraps and typographic
 * characters do not hide a match between a quote and the house rules.
 */
export function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/^\s*[-*+]\s+/gm, "") // bullet marks
    .replace(/[*`]/g, "") // emphasis and code marks
    .replace(/(?<!\w)_+|_+(?!\w)/g, "") // emphasis underscores, not the ones inside a word
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
