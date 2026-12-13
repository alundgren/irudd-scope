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
  linesToHtml,
  linesToPlainText,
  sanitizeHtmlToBlocks,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/clipboard.ts";
import {
  activeFormat,
  applyInputRule,
  backspaceAtLineStart,
  deleteAtLineEnd,
  deleteRange,
  insertImage,
  insertLines,
  insertPageLink,
  insertText,
  setLineKind,
  setLink,
  sliceLines,
  splitLine,
  toggleMark,
  type Edit,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/commands.ts";
import {
  atomSel,
  caret,
  docToLines,
  linesToDoc,
  trimTrailingLineStart,
  type Line,
  type Sel,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/lines.ts";

const lines = (markdown: string) => docToLines(parseMarkdown(markdown));
const markdown = (value: Line[] | Edit) =>
  serializeMarkdown(linesToDoc(Array.isArray(value) ? value : value.lines));
const range = (fromLine: number, from: number, toLine: number, to: number): Sel => ({
  anchor: { line: fromLine, offset: from },
  focus: { line: toLine, offset: to },
});
const at = (line: number, offset: number) => caret({ line, offset });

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

describe("notebook editor commands", () => {
  test("a selection that crosses lines is deleted, typed over and formatted as one range", () => {
    const doc = lines("# Title\n\nFirst paragraph\n\n- one\n- two");

    // From inside the heading to inside the second list item.
    const cut = deleteRange(doc, { line: 0, offset: 2 }, { line: 3, offset: 1 });
    expect(markdown(cut)).toBe("# Tiwo");
    expect(cut.sel).toEqual(at(0, 2));

    const typed = insertText(doc, range(1, 6, 2, 1), "X");
    expect(markdown(typed)).toBe("# Title\n\nFirst Xne\n\n- two");
    expect(typed.sel).toEqual(at(1, 7));

    const bold = toggleMark(doc, range(1, 6, 3, 3), "bold");
    expect(markdown(bold)).toBe("# Title\n\nFirst **paragraph**\n\n- **one**\n- **two**");
    expect(activeFormat(bold.lines, bold.sel).bold).toBe(true);
    expect(markdown(toggleMark(bold.lines, bold.sel, "bold"))).toBe(markdown(doc));
  });

  test("a selected divider or image is deleted only when the range covers it", () => {
    const doc = lines("Above\n\n---\n\n![Rings](canvas-image:img00001)\n\nBelow");
    expect(markdown(deleteRange(doc, { line: 0, offset: 2 }, { line: 3, offset: 2 }))).toBe(
      "Ablow",
    );
    expect(markdown(deleteRange(doc, { line: 1, offset: 0 }, { line: 1, offset: 1 }))).toBe(
      "Above\n\n![Rings](canvas-image:img00001)\n\nBelow",
    );
    // Typing with an image selected keeps the image and starts a paragraph after it.
    const typed = insertText(doc, atomSel(2), "x");
    expect(markdown(typed)).toBe("Above\n\n---\n\n![Rings](canvas-image:img00001)\n\nx\n\nBelow");
  });

  test("Backspace and Delete at a line edge unwrap, join, or select the divider first", () => {
    expect(markdown(backspaceAtLineStart(lines("## Title"), { line: 0, offset: 0 }))).toBe("Title");

    const joined = backspaceAtLineStart(lines("One\n\nTwo"), { line: 1, offset: 0 });
    expect(markdown(joined)).toBe("OneTwo");
    expect(joined.sel).toEqual(at(0, 3));

    const doc = lines("One\n\n---\n\nTwo");
    const selected = backspaceAtLineStart(doc, { line: 2, offset: 0 });
    expect(selected.lines).toBe(doc);
    expect(selected.sel).toEqual(atomSel(1));
    expect(deleteAtLineEnd(doc, { line: 0, offset: 3 }).sel).toEqual(atomSel(1));

    const forward = deleteAtLineEnd(lines("One\n\nTwo"), { line: 0, offset: 3 });
    expect(markdown(forward)).toBe("OneTwo");
    expect(forward.sel).toEqual(at(0, 3));
  });

  test("Enter splits lines, continues lists, and leaves an empty item or code row", () => {
    const split = splitLine(lines("- Alpha"), at(0, 5));
    expect(split.lines).toEqual([
      { kind: "bullet", inlines: [{ type: "text", text: "Alpha" }] },
      { kind: "bullet", inlines: [] },
    ]);
    const exited = splitLine(split.lines, split.sel);
    expect(exited.lines.map((line) => line.kind)).toEqual(["bullet", "paragraph"]);

    const heading = splitLine(lines("# Title"), at(0, 5));
    expect(heading.lines.map((line) => line.kind)).toEqual(["h1", "paragraph"]);
    expect(splitLine(lines("# Title"), at(0, 0)).lines.map((line) => line.kind)).toEqual([
      "paragraph",
      "h1",
    ]);

    const code = lines("```\nlet a\n```");
    const row = splitLine(code, at(0, 5));
    expect(row.lines).toEqual([{ kind: "code", lang: "", text: "let a\n" }]);
    const left = splitLine(row.lines, row.sel);
    expect(left.lines).toEqual([
      { kind: "code", lang: "", text: "let a" },
      { kind: "paragraph", inlines: [] },
    ]);
    expect(left.sel).toEqual(at(1, 0));
  });

  test("changes the kind of every selected line and toggles back to paragraphs", () => {
    const doc = lines("one\n\ntwo\n\nthree");
    const list = setLineKind(doc, range(0, 1, 2, 2), "bulletList");
    expect(markdown(list)).toBe("- one\n- two\n- three");
    expect(list.sel).toEqual(range(0, 1, 2, 2));
    expect(markdown(setLineKind(list.lines, list.sel, "bulletList"))).toBe("one\n\ntwo\n\nthree");

    // One item out of three becomes a heading; its neighbours stay list items.
    const middle = setLineKind(list.lines, at(1, 0), "h1");
    expect(markdown(middle)).toBe("- one\n\n# two\n\n- three");

    const code = setLineKind(doc, range(0, 1, 1, 2), "codeBlock");
    expect(code.lines).toEqual([
      { kind: "code", lang: "", text: "one\ntwo" },
      { kind: "paragraph", inlines: [{ type: "text", text: "three" }] },
    ]);
    expect(code.sel).toEqual(range(0, 1, 0, 6));
    const back = setLineKind(code.lines, code.sel, "codeBlock");
    expect(markdown(back)).toBe("one\n\ntwo\n\nthree");
    expect(back.sel).toEqual(range(0, 1, 1, 2));

    const divider = setLineKind(doc, at(0, 3), "divider");
    expect(divider.lines.map((line) => line.kind)).toEqual([
      "paragraph",
      "divider",
      "paragraph",
      "paragraph",
    ]);
  });

  test("applies Markdown shortcuts only right after they are typed at the line start", () => {
    const typed = (text: string): Line[] => [
      { kind: "paragraph", inlines: [{ type: "text", text }] },
    ];
    expect(applyInputRule(typed("## Section"), { line: 0, offset: 3 })?.lines).toEqual([
      { kind: "h2", inlines: [{ type: "text", text: "Section" }] },
    ]);
    expect(applyInputRule(typed("- Item"), { line: 0, offset: 2 })?.lines[0]?.kind).toBe("bullet");
    expect(applyInputRule(typed("1. First"), { line: 0, offset: 3 })?.lines[0]?.kind).toBe(
      "ordered",
    );
    expect(applyInputRule(typed("> Note"), { line: 0, offset: 2 })?.lines[0]?.kind).toBe("quote");
    expect(
      applyInputRule(typed("---"), { line: 0, offset: 3 })?.lines.map((line) => line.kind),
    ).toEqual(["divider", "paragraph"]);
    // A space typed later in "a - b" is not a shortcut.
    expect(applyInputRule(typed("a - b"), { line: 0, offset: 4 })).toBeNull();
  });

  test("links apply to the selection, extend to the whole link at a caret, and refuse unsafe URLs", () => {
    const doc = lines("Hello world");
    const linked = setLink(doc, range(0, 0, 0, 5), "https://scope.dev");
    expect(markdown(linked)).toBe("[Hello](https://scope.dev) world");
    expect(activeFormat(linked.lines, at(0, 3)).href).toBe("https://scope.dev");
    expect(markdown(setLink(linked.lines, at(0, 3), null))).toBe("Hello world");
    expect(setLink(doc, range(0, 0, 0, 5), "javascript:void(0)").lines).toBe(doc);

    // Text typed inside a link stays in it; text typed right after it does not.
    expect(markdown(insertText(linked.lines, at(0, 2), "y"))).toBe(
      "[Heyllo](https://scope.dev) world",
    );
    expect(markdown(insertText(linked.lines, at(0, 5), "!"))).toBe(
      "[Hello](https://scope.dev)! world",
    );
  });

  test("typed text takes the marks before the caret unless marks are given", () => {
    const doc = lines("**Bold** text");
    expect(markdown(insertText(doc, at(0, 4), "er"))).toBe("**Bolder** text");
    expect(markdown(insertText(doc, at(0, 4), "er", {}))).toBe("**Bold**er text");
    expect(markdown(insertText(lines("plain"), at(0, 5), "!", { bold: true }))).toBe("plain**!**");
  });

  test("inserts page links and images at the caret", () => {
    const doc = lines("Read more here.");
    const withLink = insertPageLink(doc, { line: 0, offset: 10 }, "page0002");
    expect(markdown(withLink)).toBe("Read more [[page:page0002]] here.");

    const withImage = insertImage(withLink.lines, { line: 0, offset: 9 }, "img00001");
    expect(withImage.lines.map((line) => line.kind)).toEqual(["paragraph", "image", "paragraph"]);
    expect(withImage.sel).toEqual(at(2, 0));
  });

  test("pastes one paragraph into the line and several lines around the caret", () => {
    const doc = lines("ABCD");
    const inline = insertLines(doc, at(0, 2), lines("**x**"));
    expect(markdown(inline)).toBe("AB**x**CD");

    const many = insertLines(doc, at(0, 2), lines("one\n\n- two\n- three"));
    expect(markdown(many)).toBe("ABone\n\n- two\n- threeCD");
    expect(many.sel).toEqual(at(2, 5));
  });

  test("text is never joined into or out of a code block", () => {
    const doc = lines("```\ncode\n```\n\nSee [site](https://example.com)\n\n```\nmore\n```");
    const back = backspaceAtLineStart(doc, { line: 1, offset: 0 });
    expect(back.lines).toBe(doc);
    expect(back.sel).toEqual(at(0, 4));

    const forward = deleteAtLineEnd(doc, { line: 1, offset: 8 });
    expect(forward.lines).toBe(doc);
    expect(forward.sel).toEqual(at(2, 0));

    // A selection from inside the code to inside the paragraph trims both and keeps both.
    const cut = deleteRange(doc, { line: 0, offset: 2 }, { line: 1, offset: 4 });
    expect(markdown(cut)).toBe("```\nco\n```\n\n[site](https://example.com)\n\n```\nmore\n```");
    expect(cut.sel).toEqual(at(0, 2));

    // An empty paragraph next to a code block is removed instead.
    const spaced = lines("```\ncode\n```\n\nx");
    spaced[1] = { kind: "paragraph", inlines: [] };
    expect(markdown(backspaceAtLineStart(spaced, { line: 1, offset: 0 }))).toBe("```\ncode\n```");
  });

  test("deleting the last dividers leaves the caret in the text before them", () => {
    const doc = lines("Text\n\n---\n\n---");
    const edit = deleteRange(doc, { line: 1, offset: 0 }, { line: 2, offset: 1 });
    expect(markdown(edit)).toBe("Text");
    expect(edit.sel).toEqual(at(0, 4));
  });

  test("lines pasted at the start of a heading leave the heading a heading", () => {
    const edit = insertLines(lines("# Title"), at(0, 0), lines("one\n\ntwo"));
    expect(markdown(edit)).toBe("one\n\n# twoTitle");
  });

  test("a triple-click selection stops at the end of the selected line", () => {
    const doc = lines("One\n\nTwo");
    expect(trimTrailingLineStart(doc, range(0, 0, 1, 0))).toEqual(range(0, 0, 0, 3));
    // Selecting only the line break still reaches the next line, so it can be deleted.
    expect(trimTrailingLineStart(doc, range(0, 3, 1, 0))).toEqual(range(0, 3, 1, 0));
  });
});

describe("notebook clipboard", () => {
  test("copied lines round-trip through HTML with marks, lists, page links and images", () => {
    const doc = lines(
      "# Title\n\nSee **bold** [[page:page0002]] and [site](https://scope.dev)\n\n- one\n- two\n\n```\na < b\n```\n\n---\n\n![Rings](canvas-image:img00001)",
    );
    const copied = sliceLines(doc, range(0, 0, doc.length - 1, 1));
    const html = linesToHtml(copied, () => "Saturn");
    expect(markdown(docToLines({ blocks: sanitizeHtmlToBlocks(html) }))).toBe(markdown(doc));
    expect(linesToPlainText(copied, () => "Saturn")).toBe(
      "Title\nSee bold Saturn and site\none\ntwo\na < b\n---\nRings",
    );
  });

  test("text copied from inside one line has no block around it", () => {
    const doc = lines("Hello **big** world");
    const copied = sliceLines(doc, range(0, 6, 0, 9));
    expect(linesToHtml(copied, () => "")).toBe("<strong>big</strong>");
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

  test("line breaks inside pasted preformatted text stay line breaks", () => {
    expect(serializeMarkdown({ blocks: sanitizeHtmlToBlocks("<pre>one<br>two</pre>") })).toBe(
      "```\none\ntwo\n```",
    );
  });

  test("a Google Docs copy keeps its paragraphs and only the bold it marked", () => {
    const html = `<meta charset="utf-8"><b style="font-weight:normal" id="docs-internal-guid-1"><p dir="ltr"><span style="font-weight:400">Plain and </span><span style="font-weight:700">strong</span></p><p dir="ltr"><span style="font-weight:400;font-style:italic">Second</span></p></b>`;
    expect(serializeMarkdown({ blocks: sanitizeHtmlToBlocks(html) })).toBe(
      "Plain and **strong**\n\n*Second*",
    );
  });
});
