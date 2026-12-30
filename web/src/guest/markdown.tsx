import { Fragment, type ReactNode } from "react";
import { parseHeading } from "../../../src/domain/house-rules.ts";

/*
 * Shows the Markdown of the house rules as React elements: paragraphs, lists, bold, italic, deeper
 * headings and tables. All other text, and each HTML tag, shows as plain text. The document comes
 * from a URL that the app does not control, so each step reads a line a fixed number of times.
 */

type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; start: number | null; items: Block[][] }
  | { kind: "table"; header: string[]; rows: string[][] };

/** A deeper list shows as text. The limit protects the call stack. */
const MAX_DEPTH = 6;
const LIST_ITEM = /^( *)(?:[-*+] +|• *|(\d{1,9})[.)] +)(?=\S)/;

export function Markdown({ text }: { text: string }) {
  const lines = text.split(/\r?\n/).map((line) => line.replaceAll("\t", "    ").trimEnd());
  const blocks = parseBlocks(lines, 0);
  // The section has a heading of level 2, so the first level below it is 3.
  const levels = blocks.flatMap((block) => (block.kind === "heading" ? [block.level] : []));
  const top = levels.reduce((least, level) => Math.min(least, level), 6);
  return <div className="markdown">{renderBlocks(blocks, top)}</div>;
}

function renderBlocks(blocks: Block[], topLevel: number): ReactNode {
  return blocks.map((block, index) => (
    // The blocks of a text never change their order.
    <Fragment key={index}>{renderBlock(block, topLevel)}</Fragment>
  ));
}

function renderBlock(block: Block, topLevel: number): ReactNode {
  switch (block.kind) {
    case "paragraph":
      return <p>{renderInline(block.text)}</p>;
    case "heading": {
      const Tag = (["h3", "h4", "h5", "h6"] as const)[Math.min(block.level - topLevel, 3)] ?? "h3";
      return <Tag>{block.text}</Tag>;
    }
    case "list": {
      const items = block.items.map((blocks, index) => (
        <li key={index}>{renderBlocks(blocks, topLevel)}</li>
      ));
      return block.start === null ? <ul>{items}</ul> : <ol start={block.start}>{items}</ol>;
    }
    case "table":
      return (
        <div className="markdown-table">
          <table>
            <thead>
              <tr>
                {block.header.map((cell, index) => (
                  <th key={index} scope="col">
                    {renderInline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td key={index}>{renderInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

const indentOf = (line: string) => line.length - line.trimStart().length;

function parseBlocks(lines: string[], depth: number): Block[] {
  if (depth > MAX_DEPTH) {
    const text = joinLines(lines);
    return text === "" ? [] : [{ kind: "paragraph", text }];
  }
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const closeParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: joinLines(paragraph) });
    paragraph = [];
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const heading = parseHeading(line);
    const header = parseTableHeader(line, lines[index + 1]);
    const marker = LIST_ITEM.exec(line);
    // A sentence can continue with a number at the start of a line, for example "15. June".
    const isItem = marker && (paragraph.length === 0 || !marker[2] || marker[2] === "1");
    if (heading) {
      closeParagraph();
      blocks.push({ kind: "heading", level: heading.level, text: heading.name });
      index += 1;
    } else if (header) {
      closeParagraph();
      const rows: string[][] = [];
      for (index += 2; lines[index]?.includes("|"); index += 1) {
        const cells = splitRow(lines[index]!);
        // Each row has the cells of the header. A cell that is absent is empty.
        rows.push(header.map((_, column) => cells[column] ?? ""));
      }
      blocks.push({ kind: "table", header, rows });
    } else if (isItem) {
      closeParagraph();
      const end = findListEnd(lines, index, marker);
      blocks.push(parseList(lines.slice(index, end), marker, depth));
      index = end;
    } else {
      if (line === "") closeParagraph();
      else paragraph.push(line);
      index += 1;
    }
  }
  closeParagraph();
  return blocks;
}

const joinLines = (lines: string[]) =>
  lines
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");

/** The marker belongs to the list that starts with `first`, and not to a list inside or after it. */
function isSibling(marker: RegExpExecArray, first: RegExpExecArray): boolean {
  const isSameKind = (marker[2] === undefined) === (first[2] === undefined);
  return isSameKind && !isInside(marker[1]!.length, first);
}

/** A list inside an item has 2 or more spaces before it. */
const isInside = (indent: number, first: RegExpExecArray) => indent >= first[1]!.length + 2;

/** The index of the first line below the list. */
function findListEnd(lines: string[], start: number, first: RegExpExecArray): number {
  let end = start + 1;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line === "") continue;
    const marker = LIST_ITEM.exec(line);
    const belongs =
      isInside(indentOf(line), first) ||
      (marker
        ? isSibling(marker, first)
        : // A line directly below an item continues its text.
          lines[index - 1] !== "" && !parseHeading(line));
    if (!belongs) break;
    end = index + 1;
  }
  return end;
}

function parseList(lines: string[], first: RegExpExecArray, depth: number): Block {
  const items: string[][] = [];
  for (const line of lines) {
    const marker = LIST_ITEM.exec(line);
    if (marker && isSibling(marker, first)) items.push([line.slice(marker[0].length)]);
    else items.at(-1)!.push(line.slice(Math.min(indentOf(line), first[0].length)));
  }
  return {
    kind: "list",
    start: first[2] === undefined ? null : Number(first[2]),
    items: items.map((item) => parseBlocks(item, depth + 1)),
  };
}

/** The cells of a table header, or null if the next line is not a line such as "| --- | :-: |". */
function parseTableHeader(line: string, next: string | undefined): string[] | null {
  if (!line.includes("|") || !next?.includes("|")) return null;
  const marks = splitRow(next);
  if (!marks.every((mark) => /^:?-+:?$/.test(mark))) return null;
  const cells = splitRow(line);
  return cells.length === marks.length ? cells : null;
}

function splitRow(line: string): string[] {
  const cells = line
    .trim()
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replaceAll("\\|", "|").trim());
  if (cells[0] === "") cells.shift();
  if (cells.at(-1) === "") cells.pop();
  return cells;
}

type Open = { mark: string; children: ReactNode[] };

/**
 * Bold and italic. It reads the text one time and keeps the open marks. Each mark can be open one
 * time only, so the list has at most 4 entries. A mark without its partner stays in the text.
 */
function renderInline(text: string): ReactNode {
  const root: ReactNode[] = [];
  const open: Open[] = [];
  const add = (node: ReactNode) => (open.at(-1)?.children ?? root).push(node);
  const isOpen = (mark: string) => open.some((entry) => entry.mark === mark);
  const dropLast = () => {
    const { mark, children } = open.pop()!;
    add(mark);
    for (const child of children) add(child);
  };

  let position = 0;
  for (const part of text.split(/(\*+|_+)/)) {
    const before = text[position - 1] ?? " ";
    position += part.length;
    const after = text[position] ?? " ";
    const sign = part[0];
    if ((sign !== "*" && sign !== "_") || part.length > 3) {
      if (part !== "") add(part);
      continue;
    }
    // An underscore inside a word, such as Guest_Wifi, is a part of the word.
    const isWord = (character: string) => sign === "_" && /[\p{L}\p{N}]/u.test(character);
    let count = part.length;
    if (/\S/.test(before) && !isWord(after)) {
      for (;;) {
        const match = open.findLast(({ mark }) => mark[0] === sign && mark.length <= count);
        if (!match) break;
        while (open.at(-1) !== match) dropLast();
        open.pop();
        const Tag = match.mark.length === 2 ? "strong" : "em";
        add(<Tag key={position - count}>{withKeys(match.children)}</Tag>);
        count -= match.mark.length;
      }
    }
    if (/\S/.test(after) && !isWord(before)) {
      for (const mark of [sign.repeat(2), sign]) {
        if (count < mark.length || isOpen(mark)) continue;
        open.push({ mark, children: [] });
        count -= mark.length;
      }
    }
    if (count > 0) add(sign.repeat(count));
  }
  while (open.length > 0) dropLast();
  return withKeys(root);
}

/** The parts of a text never change their order. */
const withKeys = (nodes: ReactNode[]) =>
  nodes.map((node, index) => <Fragment key={index}>{node}</Fragment>);
