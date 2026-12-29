import { normalizeText, stripMarkdown } from "./text.ts";

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const ENDS_SENTENCE = /[.!?]["')*_]*$/;
const STARTS_SENTENCE = /^["'(*_]*[\p{Lu}\p{N}]/u;
// These words end with a period inside a sentence. A wrong join only makes a passage longer.
const ABBREVIATION =
  /^\W*(?:[ap]\.m|e\.g|i\.e|etc|approx|no|nr|st|mr|mrs|ms|dr|apt|max|min)\.["')*_]*$/i;

/** Splits the Markdown text of a section into sentences. A sentence never joins two list items. */
export function splitPassages(text: string): string[] {
  const blocks: string[][] = [];
  let isOpen = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      isOpen = false;
      continue;
    }
    if (!isOpen || LIST_ITEM.test(line)) blocks.push([]);
    blocks.at(-1)!.push(line);
    isOpen = true;
  }
  return blocks.flatMap((lines) => splitSentences(stripMarkdown(lines.join("\n"))));
}

function splitSentences(block: string): string[] {
  const sentences: string[][] = [[]];
  const words = block.split(" ").filter((word) => word !== "");
  words.forEach((word, index) => {
    const previous = words[index - 1];
    const isListNumber = index === 1 && LIST_ITEM.test(`${previous} `);
    const isStart =
      previous !== undefined &&
      !isListNumber &&
      ENDS_SENTENCE.test(previous) &&
      !ABBREVIATION.test(previous) &&
      STARTS_SENTENCE.test(word);
    if (isStart) sentences.push([]);
    sentences.at(-1)!.push(word);
  });
  return sentences.map((sentence) => sentence.join(" ")).filter((sentence) => sentence !== "");
}

/**
 * Finds the complete sentences around a quote. A quote can omit a "not" that comes before it,
 * so the app never uses the quote itself. Returns null if the quote is not in the text, or if
 * it starts or ends inside a word, a number or a time.
 */
export function findPassage(sectionText: string, quote: string): string | null {
  const passages = splitPassages(sectionText);
  const normalized = passages.map(normalizeText);
  const text = normalized.join(" ");
  const wanted = normalizeText(quote);

  for (let start = text.indexOf(wanted); start !== -1; start = text.indexOf(wanted, start + 1)) {
    const end = start + wanted.length;
    if (cutsToken(text, start) || cutsToken(text, end)) continue;
    let nextOffset = 0;
    const around = passages.filter((_, index) => {
      const offset = nextOffset;
      nextOffset += normalized[index]!.length + 1; // One space is between two passages.
      return offset < end && offset + normalized[index]!.length > start;
    });
    return around.join(" ");
  }
  return null;
}

/** True if the position is inside one word, one number or one time. */
function cutsToken(text: string, position: number): boolean {
  const before = text.slice(Math.max(0, position - 2), position);
  const after = text.slice(position, position + 2);
  return (
    (/[\p{L}\p{N}]$/u.test(before) && /^[\p{L}\p{N}]/u.test(after)) ||
    // "11|:00", "2|.0", "11:|00" and "2.|0"
    (/\d$/.test(before) && /^[:.,]\d/.test(after)) ||
    (/\d[:.,]$/.test(before) && /^\d/.test(after))
  );
}
