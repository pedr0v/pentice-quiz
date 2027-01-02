// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { annexMarkdown } from "../../eval/sets.ts";
import { parseHouseRules } from "../../src/domain/house-rules.ts";
import { stripMarkdown } from "../../src/domain/text.ts";
import { Markdown } from "../../web/src/guest/markdown.tsx";
import { cpuMs } from "../support/cpu-time.ts";

afterEach(cleanup);

/** The HTML that the Markdown makes, without the element around it. */
const html = (text: string) =>
  render(<Markdown text={text} />).container.querySelector(".markdown")!.innerHTML;

describe("the Markdown of a section", () => {
  test.each([
    ["a paragraph on two lines", "One\ntwo.\n\nThree.", "<p>One two.</p><p>Three.</p>"],
    [
      "a bullet list with a wrapped line",
      "- One\n  more\n- Two\n* Three",
      "<ul><li><p>One more</p></li><li><p>Two</p></li><li><p>Three</p></li></ul>",
    ],
    [
      "a list directly below its introduction",
      "Bring:\n• a key\n•an ID",
      "<p>Bring:</p><ul><li><p>a key</p></li><li><p>an ID</p></li></ul>",
    ],
    [
      "a numbered list that starts at 3, with a blank line",
      "3. One\n\n4. Two",
      '<ol start="3"><li><p>One</p></li><li><p>Two</p></li></ol>',
    ],
    [
      "a bullet list inside a numbered list",
      "1. One\n  - a\n  - b\n2. Two",
      '<ol start="1"><li><p>One</p><ul><li><p>a</p></li><li><p>b</p></li></ul></li><li><p>Two</p></li></ol>',
    ],
    ["a paragraph after a list", "- One\n\nTwo", "<ul><li><p>One</p></li></ul><p>Two</p>"],
    [
      "a sentence that continues with a number",
      "Open until\n15. June",
      "<p>Open until 15. June</p>",
    ],
    [
      "bold text",
      "At **4:00 PM** or __later__.",
      "<p>At <strong>4:00 PM</strong> or <strong>later</strong>.</p>",
    ],
    ["italic text", "*Not* on _Monday_.", "<p><em>Not</em> on <em>Monday</em>.</p>"],
    [
      "bold and italic text together",
      "***No*** pets, **not *one***.",
      "<p><strong><em>No</em></strong> pets, <strong>not <em>one</em></strong>.</p>",
    ],
    [
      "marks that are not bold or italic",
      "Use Guest_Wifi_2, 2 * 3, **open and ____.",
      "<p>Use Guest_Wifi_2, 2 * 3, **open and ____.</p>",
    ],
    [
      "deeper headings, which start below the heading of the section",
      "#### Dogs\nYes.\n##### Large **dogs**\nNo.",
      "<h3>Dogs</h3><p>Yes.</p><h4>Large dogs</h4><p>No.</p>",
    ],
    [
      "a table with a short row and an escaped line",
      "| Unit | Fee |\n| --- | :-: |\n| A \\| B | **$20** |\n| C |\n\nEnd.",
      '<div class="markdown-table"><table><thead><tr><th scope="col">Unit</th><th scope="col">Fee</th></tr></thead>' +
        "<tbody><tr><td>A | B</td><td><strong>$20</strong></td></tr><tr><td>C</td><td></td></tr></tbody></table></div><p>End.</p>",
    ],
    ["a line that is no table", "Yes | No\n\n---", "<p>Yes | No</p><p>---</p>"],
  ])("%s", (_, text, expected) => {
    expect(html(text)).toBe(expected);
  });

  test("HTML shows as text and makes no element", () => {
    const text = `<script>alert(1)</script>\n\n- <img src=x onerror="alert(1)">\n\n[a](javascript:alert(1))`;
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector("script, img, a")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  test.each(["harbor-lofts", "pine-court"] as const)("%s keeps each word", (building) => {
    for (const { text } of parseHouseRules(annexMarkdown(building))!.sections) {
      const { container } = render(<Markdown text={text} />);
      const words = (value: string) => value.replace(/\s/g, "");
      expect(words(container.textContent!)).toBe(words(stripMarkdown(text)));
      expect(container.querySelectorAll("li")).toHaveLength(text.match(/^- /gm)?.length ?? 0);
      expect(container.querySelectorAll("strong")).toHaveLength(
        text.match(/\*\*[^*]+\*\*/g)?.length ?? 0,
      );
    }
  });

  test.each([
    ["list marks on one line", "- ".repeat(50_000) + "end"],
    ["marks that stay open", "**a _b ".repeat(20_000)],
    ["items with other marks", "- a\n1. b\n".repeat(10_000)],
    ["blank lines", `- a${"\n".repeat(100_000)}b`],
  ])("a hostile document does not block the page: %s", (_, text) => {
    const start = cpuMs();
    html(text);
    expect(cpuMs() - start).toBeLessThan(10_000);
  });
});
