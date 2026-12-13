import { describe, expect, test } from "vite-plus/test";
import {
  extractHeadings,
  extractImageIds,
  extractPageLinks,
  extractPlainText,
  parseMarkdown,
  serializeMarkdown,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/doc.ts";
import {
  activeFormatAt,
  applyMarkdownInputRule,
  backspaceAtBlockStart,
  insertImageBlockAt,
  insertPageLinkAt,
  setBlockKind,
  setInlineLink,
  splitBlockAt,
  toggleInlineMark,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/commands.ts";
import { sanitizeHtmlToBlocks } from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/paste.ts";

describe("notebook doc AST and Markdown codec", () => {
  test("round-trips all block types, inline marks, page links, and inline images", () => {
    const md = [
      "# Mission Overview",
      "Launched **Voyager 1** and *Voyager 2* with `RTG` power and [JPL](https://jpl.nasa.gov).",
      "See [[page:abcd1234]] for trajectory details.",
      "## Instruments",
      "- Magnetometer\n- Plasma **wave** subsystem",
      "1. Jupiter flyby\n2. Saturn flyby",
      "> Pale blue dot from 6 billion km.",
      "```ts\nconst au = 149_597_870;\n```",
      "---",
      "![Saturn rings \\[enhanced\\]](canvas-image:img00001)",
    ].join("\n\n");

    const doc = parseMarkdown(md);
    expect(doc.blocks.map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "paragraph",
      "heading",
      "bulletList",
      "orderedList",
      "blockquote",
      "codeBlock",
      "divider",
      "imageBlock",
    ]);

    expect(extractHeadings(doc)).toEqual([
      { level: 1, text: "Mission Overview" },
      { level: 2, text: "Instruments" },
    ]);
    expect(extractPageLinks(doc)).toEqual(["abcd1234"]);
    expect(extractImageIds(doc)).toEqual(["img00001"]);
    expect(extractPlainText(doc, (id) => (id === "abcd1234" ? "Trajectory" : id))).toContain(
      "See Trajectory for trajectory details.",
    );

    const serialized = serializeMarkdown(doc);
    const reparsed = parseMarkdown(serialized);
    expect(reparsed).toEqual(doc);
  });

  test("round-trips tricky Markdown edge cases (code blank lines, fences, URL parens, block-starter text, adjacent marks)", () => {
    const doc = {
      blocks: [
        { type: "codeBlock" as const, lang: "md", text: "line 1\n\n\n```js\ncode\n```" },
        {
          type: "paragraph" as const,
          inlines: [{ type: "text" as const, text: "- not a list item" }],
        },
        {
          type: "paragraph" as const,
          inlines: [
            {
              type: "text" as const,
              text: "Voyager",
              href: "https://en.wikipedia.org/wiki/Voyager_(spacecraft)",
            },
            { type: "text" as const, text: " " },
            { type: "text" as const, text: "a", italic: true },
            { type: "text" as const, text: "b", bold: true },
          ],
        },
      ],
    };
    const serialized = serializeMarkdown(doc);
    const reparsed = parseMarkdown(serialized);
    expect(reparsed.blocks[0]).toEqual(doc.blocks[0]);
    expect(reparsed.blocks[1]).toEqual(doc.blocks[1]);
    expect(reparsed.blocks[2]?.type).toBe("paragraph");
    if (reparsed.blocks[2]?.type === "paragraph") {
      expect(reparsed.blocks[2].inlines[0]).toMatchObject({
        text: "Voyager",
        href: "https://en.wikipedia.org/wiki/Voyager_%28spacecraft%29",
      });
      expect(reparsed.blocks[2].inlines[2]).toEqual({ type: "text", text: "a", italic: true });
      expect(reparsed.blocks[2].inlines[3]).toEqual({ type: "text", text: "b", bold: true });
    }
  });

  test("strips unsafe javascript: links when parsing Markdown", () => {
    const doc = parseMarkdown("Click [here](javascript:alert(1)) now.");
    expect(doc.blocks[0]).toEqual({
      type: "paragraph",
      inlines: [{ type: "text", text: "Click [here](javascript:alert(1)) now." }],
    });
  });
});

describe("notebook custom editor commands and input rules", () => {
  test("toggles bold, italic, code, and safe external links cleanly", () => {
    const doc = parseMarkdown("Hello world");
    const bolded = toggleInlineMark(doc, { blockIndex: 0, start: 6, end: 11 }, "bold");
    expect(serializeMarkdown(bolded.doc)).toBe("Hello **world**");
    expect(activeFormatAt(bolded.doc, { blockIndex: 0, start: 6, end: 11 }).bold).toBe(true);

    const unbolded = toggleInlineMark(bolded.doc, { blockIndex: 0, start: 6, end: 11 }, "bold");
    expect(serializeMarkdown(unbolded.doc)).toBe("Hello world");

    const linked = setInlineLink(
      unbolded.doc,
      { blockIndex: 0, start: 0, end: 5 },
      "https://scope.dev",
    );
    expect(serializeMarkdown(linked.doc)).toBe("[Hello](https://scope.dev) world");
    expect(activeFormatAt(linked.doc, { blockIndex: 0, start: 0, end: 5 }).href).toBe(
      "https://scope.dev",
    );

    // Unsafe URLs are rejected without modifying the document.
    const unsafe = setInlineLink(
      unbolded.doc,
      { blockIndex: 0, start: 0, end: 5 },
      "javascript:void(0)",
    );
    expect(serializeMarkdown(unsafe.doc)).toBe("Hello world");
  });

  test("applies live Markdown input rules at block start", () => {
    const para = (text: string) => ({
      blocks: [{ type: "paragraph" as const, inlines: [{ type: "text" as const, text }] }],
    });

    const h2 = applyMarkdownInputRule(para("## Section"), { blockIndex: 0 });
    expect(h2?.doc.blocks[0]).toEqual({
      type: "heading",
      level: 2,
      inlines: [{ type: "text", text: "Section" }],
    });

    const ul = applyMarkdownInputRule(para("- Item"), { blockIndex: 0 });
    expect(ul?.doc.blocks[0]).toEqual({
      type: "bulletList",
      items: [[{ type: "text", text: "Item" }]],
    });

    const ol = applyMarkdownInputRule(para("1. First"), { blockIndex: 0 });
    expect(ol?.doc.blocks[0]).toEqual({
      type: "orderedList",
      items: [[{ type: "text", text: "First" }]],
    });

    const quote = applyMarkdownInputRule(para("> Note"), { blockIndex: 0 });
    expect(quote?.doc.blocks[0]).toEqual({
      type: "blockquote",
      inlines: [{ type: "text", text: "Note" }],
    });

    const hr = applyMarkdownInputRule(para("---"), { blockIndex: 0 });
    expect(hr?.doc.blocks.map((b) => b.type)).toEqual(["divider", "paragraph"]);
  });

  test("inserts atomic page links and inline images at exact caret offset", () => {
    const doc = parseMarkdown("Read more here.");
    const withLink = insertPageLinkAt(doc, { blockIndex: 0, offset: 10 }, "page0002");
    expect(serializeMarkdown(withLink.doc)).toBe("Read more [[page:page0002]] here.");

    const withImg = insertImageBlockAt(
      withLink.doc,
      { blockIndex: 0, offset: 9 },
      "img00001",
      "Diagram",
    );
    expect(withImg.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "imageBlock", "paragraph"]);
    expect(serializeMarkdown(withImg.doc)).toContain("![Diagram](canvas-image:img00001)");
  });

  test("splits lists on Enter and unwraps/merges on Backspace", () => {
    const listDoc = setBlockKind(parseMarkdown("Alpha"), { blockIndex: 0 }, "bulletList").doc;
    const split = splitBlockAt(listDoc, { blockIndex: 0, itemIndex: 0, start: 5, end: 5 });
    expect(split.doc.blocks[0]).toEqual({
      type: "bulletList",
      items: [[{ type: "text", text: "Alpha" }], []],
    });
    // Enter on empty list item exits list to paragraph.
    const exited = splitBlockAt(split.doc, { blockIndex: 0, itemIndex: 1, start: 0, end: 0 });
    expect(exited.doc.blocks.map((b) => b.type)).toEqual(["bulletList", "paragraph"]);

    // Backspace at offset 0 of heading unwraps to paragraph.
    const headingDoc = parseMarkdown("## Title");
    const unwrapped = backspaceAtBlockStart(headingDoc, { blockIndex: 0 });
    expect(unwrapped.doc.blocks[0]?.type).toBe("paragraph");

    // Converting one item in a 3-item list preserves sibling items before and after it.
    const threeItems = parseMarkdown("- one\n- two\n- three");
    const converted = setBlockKind(threeItems, { blockIndex: 0, itemIndex: 1 }, "h1");
    expect(converted.doc.blocks.map((b) => b.type)).toEqual([
      "bulletList",
      "heading",
      "bulletList",
    ]);
    expect(serializeMarkdown(converted.doc)).toBe("- one\n\n# two\n\n- three");
  });

  test("sanitizes pasted HTML by stripping foreign styles, scripts, and unsafe links", () => {
    const html = `
      <div style="font-family: Comic Sans; color: red" class="external">
        <script>alert("xss")</script>
        <h2 style="font-size: 99px">Title</h2>
        <p><strong style="color: blue">Bold</strong> and <a href="javascript:bad()">unsafe</a> and <a href="https://example.com">safe</a></p>
        <ul><li>One</li><li><em>Two</em></li></ul>
      </div>
    `;
    const blocks = sanitizeHtmlToBlocks(html);
    expect(blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "bulletList"]);
    const md = serializeMarkdown({ blocks });
    expect(md).toContain("## Title");
    expect(md).toContain("**Bold** and unsafe and [safe](https://example.com)");
    expect(md).not.toContain("script");
    expect(md).not.toContain("Comic Sans");
    expect(md).not.toContain("javascript:");
  });
});
