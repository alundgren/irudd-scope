import { describe, expect, test } from "vite-plus/test";
import type { CanvasOp, CardContent } from "../../apps/desktop/src/canvas-records/contract.ts";
import { applyOps } from "../../apps/desktop/src/canvas-records/changes.ts";
import { keysBetween } from "../../apps/desktop/src/canvas-records/order.ts";
import {
  blockOps,
  extractHeadings,
  extractImageIds,
  extractPageLinks,
  extractPlainText,
  pageBlocks,
  type Block,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import { notebookCard } from "../../apps/desktop/src/plugins/canvas/cards/notebook/contract.ts";
import {
  linesToPlainText,
  plainTextToLines,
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
  setImageLayout,
  setLineKind,
  setLink,
  sliceLines,
  splitLine,
  toggleMark,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/commands.ts";
import {
  assignIds,
  atomSel,
  caret,
  trimTrailingLineStart,
  type Line,
  type Sel,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/lines.ts";
import { blocks, lines, pageBlockRecords, show } from "../notebook-fixture.ts";

const range = (fromLine: number, from: number, toLine: number, to: number): Sel => ({
  anchor: { line: fromLine, offset: from },
  focus: { line: toLine, offset: to },
});
const at = (line: number, offset: number) => caret({ line, offset });

const PAGE = "page0001";
const page: CardContent = { [PAGE]: { type: "page", order: "V", title: "Page" } };

/** Saves `next` as the page's blocks the way the editor does and returns the ops it sent. */
function save(content: CardContent, next: readonly Block[]) {
  const { ops } = blockOps(PAGE, pageBlocks(content, PAGE), next);
  const after = ops.length ? applyOps(content, ops).content : content;
  for (const record of Object.values(after)) notebookCard.validate(record);
  return { ops, content: after };
}

const kinds = (ops: readonly CanvasOp[]) => ops.map((op) => `${op.op} ${op.id}`);

describe("notebook blocks", () => {
  test("a page is read from its block records in order, whatever page the others are on", () => {
    const content: CardContent = {
      ...page,
      other001: { type: "page", order: "k", title: "Other" },
      ...pageBlockRecords("other001", "Elsewhere", "oth"),
      ...pageBlockRecords(
        PAGE,
        [
          "# Mission Overview",
          "Launched **Voyager 1** with `RTG` power and [JPL](https://jpl.nasa.gov).",
          "See [[page:abcd1234]] for trajectory details.",
          "## Instruments",
          "- Magnetometer\n- Plasma **wave** subsystem",
          "1. Jupiter flyby\n2. Saturn flyby",
          "> Pale blue dot from 6 billion km.",
          "```ts\nconst au = 149_597_870;\n```",
          "---",
          "![Saturn rings](canvas-image:img00001)",
        ].join("\n\n"),
      ),
    };
    for (const record of Object.values(content)) notebookCard.validate(record);

    const read = pageBlocks(content, PAGE);
    expect(read.map((block) => block.kind)).toEqual([
      "h1",
      "paragraph",
      "paragraph",
      "h2",
      "bullet",
      "bullet",
      "ordered",
      "ordered",
      "quote",
      "code",
      "divider",
      "image",
    ]);
    expect(pageBlocks(content, "other001").map((block) => block.id)).toEqual(["oth00001"]);
    expect(pageBlocks(content, "nopage01")).toEqual([]);

    expect(extractHeadings(read)).toEqual([
      { level: 1, text: "Mission Overview" },
      { level: 2, text: "Instruments" },
    ]);
    expect(extractPageLinks(read)).toEqual(["abcd1234"]);
    expect(extractImageIds(read)).toEqual(["img00001"]);
    expect(extractPlainText(read, (id) => (id === "abcd1234" ? "Trajectory" : id))).toContain(
      "See Trajectory for trajectory details.",
    );
  });

  test("the contract refuses text with a line break, an unsafe link and unknown fields", () => {
    const block = (extra: Record<string, unknown>) => ({
      type: "block",
      page: PAGE,
      order: "V",
      ...extra,
    });
    const text = (run: Record<string, unknown>) =>
      block({ kind: "paragraph", inlines: [{ type: "text", ...run }] });
    expect(() => notebookCard.validate(text({ text: "fine", bold: true }))).not.toThrow();
    expect(() => notebookCard.validate(text({ text: "two\nlines" }))).toThrow();
    expect(() => notebookCard.validate(text({ text: "" }))).toThrow();
    expect(() => notebookCard.validate(text({ text: "x", href: "javascript:alert(1)" }))).toThrow();
    expect(() => notebookCard.validate(block({ kind: "divider", inlines: [] }))).toThrow();
    expect(() =>
      notebookCard.validate(block({ kind: "code", lang: "", text: "a\n\nb" })),
    ).not.toThrow();
    expect(() =>
      notebookCard.validate({ type: "page", order: "V", title: "Old", body: "# Markdown" }),
    ).toThrow();
    // Code is a block of its own, never a mark on text inside a line.
    expect(() => notebookCard.validate(text({ text: "x", code: true }))).toThrow();
  });

  test("an image saves its width and float, and drops them when they are taken away", () => {
    const image = (extra: Record<string, unknown>) => ({
      type: "block",
      page: PAGE,
      order: "V",
      kind: "image",
      imageId: "img00001",
      caption: "",
      ...extra,
    });
    expect(() => notebookCard.validate(image({ width: 40, float: "left" }))).not.toThrow();
    expect(() => notebookCard.validate(image({ width: 19 }))).toThrow();
    expect(() => notebookCard.validate(image({ width: 101 }))).toThrow();
    expect(() => notebookCard.validate(image({ width: 40.5 }))).toThrow();
    expect(() => notebookCard.validate(image({ float: "center" }))).toThrow();

    const plain = lines("![Rings](canvas-image:img00001)");
    const sized = setImageLayout(plain, 0, { width: 44.6, float: "right" });
    expect(sized[0]).toMatchObject({ width: 45, float: "right" });
    expect(setImageLayout(sized, 0, { width: 5 })[0]).toMatchObject({ width: 20 });
    expect(setImageLayout(sized, 0, { width: 45 })).toBe(sized);
    expect(setImageLayout(lines("Text"), 0, { width: 50 })).toEqual(lines("Text"));

    const first = save(
      page,
      assignIds(sized, () => "blk00001"),
    );
    expect(first.content.blk00001).toMatchObject({ width: 45, float: "right" });
    const back = setImageLayout(sized, 0, { width: null, float: null });
    const second = save(
      first.content,
      assignIds(back, () => "blk00001"),
    );
    expect(second.ops).toEqual([
      { op: "set", id: "blk00001", fields: { width: null, float: null } },
    ]);
    expect(second.content.blk00001).not.toHaveProperty("width");
    expect(second.content.blk00001).not.toHaveProperty("float");
  });

  test("saving writes only the blocks and fields that changed", () => {
    const first = save(page, blocks("# Title\n\nOne\n\nTwo"));
    expect(kinds(first.ops)).toEqual(["put blk00001", "put blk00002", "put blk00003"]);
    expect(show(pageBlocks(first.content, PAGE))).toBe("# Title\n\nOne\n\nTwo");

    // Typing in one paragraph sets that block's text and nothing else.
    const typed = blocks("# Title\n\nOne more\n\nTwo");
    const second = save(first.content, typed);
    expect(second.ops).toEqual([
      { op: "set", id: "blk00002", fields: { inlines: [{ type: "text", text: "One more" }] } },
    ]);
    expect(save(second.content, typed).ops).toEqual([]);

    // A paragraph that becomes a code block drops its inlines.
    const [title, one, two] = typed;
    const code: Block = { id: one!.id, kind: "code", lang: "", text: "One more" };
    const third = save(second.content, [title!, code, two!]);
    expect(third.ops).toEqual([
      {
        op: "set",
        id: "blk00002",
        fields: { kind: "code", lang: "", text: "One more", inlines: null },
      },
    ]);
    expect(third.content.blk00002).not.toHaveProperty("inlines");
  });

  test("adding, moving and deleting a block leaves the order keys of the others alone", () => {
    const saved = save(page, blocks("One\n\nTwo\n\nThree")).content;
    const [one, two, three] = pageBlocks(saved, PAGE);
    const added: Block = { id: "new00001", kind: "paragraph", inlines: [] };

    const inserted = save(saved, [one!, added, two!, three!]);
    expect(kinds(inserted.ops)).toEqual(["put new00001"]);
    expect(pageBlocks(inserted.content, PAGE).map((block) => block.id)).toEqual([
      "blk00001",
      "new00001",
      "blk00002",
      "blk00003",
    ]);

    const moved = save(saved, [three!, one!, two!]);
    expect(moved.ops).toHaveLength(1);
    expect(moved.ops[0]).toMatchObject({ op: "set", id: "blk00003" });
    expect(Object.keys((moved.ops[0] as { fields: object }).fields)).toEqual(["order"]);
    expect(pageBlocks(moved.content, PAGE).map((block) => block.id)).toEqual([
      "blk00003",
      "blk00001",
      "blk00002",
    ]);

    expect(kinds(save(saved, [one!, three!]).ops)).toEqual(["del blk00002"]);
  });

  test("many blocks added in one spot keep short order keys", () => {
    const keys = keysBetween(undefined, undefined, 2000);
    expect([...keys].sort()).toEqual(keys);
    expect(new Set(keys).size).toBe(2000);
    expect(Math.max(...keys.map((key) => key.length))).toBeLessThanOrEqual(3);

    // Two hundred lines typed one after another at the end of a page.
    let content = save(page, blocks("Start")).content;
    for (let i = 0; i < 200; i++) {
      const next: Block = {
        id: `add${String(i).padStart(5, "0")}`,
        kind: "paragraph",
        inlines: [],
      };
      content = save(content, [...pageBlocks(content, PAGE), next]).content;
    }
    const all = pageBlocks(content, PAGE);
    expect(all).toHaveLength(201);
    expect(all.at(-1)?.id).toBe("add00199");
    expect(Math.max(...all.map((block) => block.order.length))).toBeLessThanOrEqual(24);
  });
});

describe("notebook block IDs in the editor", () => {
  const doc = () => blocks("# Title\n\nFirst\n\nSecond");
  const ids = (value: readonly Line[]) => value.map((line) => line.id);

  test("a changed line keeps its ID and a new line gets one", () => {
    let next = 0;
    const newId = () => `new${String(++next).padStart(5, "0")}`;

    const typed = assignIds(insertText(doc(), at(1, 5), "!").lines, newId);
    expect(ids(typed)).toEqual(["blk00001", "blk00002", "blk00003"]);

    // Enter in the middle keeps the first half; Enter at the start keeps the text.
    expect(ids(assignIds(splitLine(doc(), at(1, 2)).lines, newId))).toEqual([
      "blk00001",
      "blk00002",
      "new00001",
      "blk00003",
    ]);
    expect(ids(assignIds(splitLine(doc(), at(1, 0)).lines, newId))).toEqual([
      "blk00001",
      "new00002",
      "blk00002",
      "blk00003",
    ]);

    // Joining two lines keeps the first; changing the kind keeps the line.
    expect(ids(backspaceAtLineStart(doc(), { line: 2, offset: 0 }).lines)).toEqual([
      "blk00001",
      "blk00002",
    ]);
    expect(ids(setLineKind(doc(), range(1, 0, 2, 3), "codeBlock").lines)).toEqual([
      "blk00001",
      "blk00002",
    ]);
    expect(ids(setLineKind(doc(), at(1, 0), "bulletList").lines)).toEqual(ids(doc()));
    expect(ids(toggleMark(doc(), range(0, 0, 2, 3), "bold").lines)).toEqual(ids(doc()));
  });

  test("copied lines carry no IDs, so pasting them makes new blocks", () => {
    const copied = sliceLines(doc(), range(0, 0, 2, 6));
    expect(ids(copied)).toEqual([undefined, undefined, undefined]);
    const pasted = insertLines(doc(), at(2, 6), doc());
    expect(ids(pasted.lines)).toEqual(["blk00001", "blk00002", "blk00003", undefined, undefined]);
  });
});

describe("notebook editor commands", () => {
  test("a selection that crosses lines is deleted, typed over and formatted as one range", () => {
    const doc = lines("# Title\n\nFirst paragraph\n\n- one\n- two");

    // From inside the heading to inside the second list item.
    const cut = deleteRange(doc, { line: 0, offset: 2 }, { line: 3, offset: 1 });
    expect(show(cut)).toBe("# Tiwo");
    expect(cut.sel).toEqual(at(0, 2));

    const typed = insertText(doc, range(1, 6, 2, 1), "X");
    expect(show(typed)).toBe("# Title\n\nFirst Xne\n\n- two");
    expect(typed.sel).toEqual(at(1, 7));

    const bold = toggleMark(doc, range(1, 6, 3, 3), "bold");
    expect(show(bold)).toBe("# Title\n\nFirst **paragraph**\n\n- **one**\n- **two**");
    expect(activeFormat(bold.lines, bold.sel).bold).toBe(true);
    expect(show(toggleMark(bold.lines, bold.sel, "bold"))).toBe(show(doc));
  });

  test("a selected divider or image is deleted only when the range covers it", () => {
    const doc = lines("Above\n\n---\n\n![Rings](canvas-image:img00001)\n\nBelow");
    expect(show(deleteRange(doc, { line: 0, offset: 2 }, { line: 3, offset: 2 }))).toBe("Ablow");
    expect(show(deleteRange(doc, { line: 1, offset: 0 }, { line: 1, offset: 1 }))).toBe(
      "Above\n\n![Rings](canvas-image:img00001)\n\nBelow",
    );
    // Typing with an image selected keeps the image and starts a paragraph after it.
    const typed = insertText(doc, atomSel(2), "x");
    expect(show(typed)).toBe("Above\n\n---\n\n![Rings](canvas-image:img00001)\n\nx\n\nBelow");
  });

  test("Backspace and Delete at a line edge unwrap, join, or select the divider first", () => {
    expect(show(backspaceAtLineStart(lines("## Title"), { line: 0, offset: 0 }))).toBe("Title");

    const joined = backspaceAtLineStart(lines("One\n\nTwo"), { line: 1, offset: 0 });
    expect(show(joined)).toBe("OneTwo");
    expect(joined.sel).toEqual(at(0, 3));

    const doc = lines("One\n\n---\n\nTwo");
    const selected = backspaceAtLineStart(doc, { line: 2, offset: 0 });
    expect(selected.lines).toBe(doc);
    expect(selected.sel).toEqual(atomSel(1));
    expect(deleteAtLineEnd(doc, { line: 0, offset: 3 }).sel).toEqual(atomSel(1));

    const forward = deleteAtLineEnd(lines("One\n\nTwo"), { line: 0, offset: 3 });
    expect(show(forward)).toBe("OneTwo");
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
    expect(show(list)).toBe("- one\n- two\n- three");
    expect(list.sel).toEqual(range(0, 1, 2, 2));
    expect(show(setLineKind(list.lines, list.sel, "bulletList"))).toBe("one\n\ntwo\n\nthree");

    // One item out of three becomes a heading; its neighbours stay list items.
    const middle = setLineKind(list.lines, at(1, 0), "h1");
    expect(show(middle)).toBe("- one\n\n# two\n\n- three");

    const code = setLineKind(doc, range(0, 1, 1, 2), "codeBlock");
    expect(code.lines).toEqual([
      { kind: "code", lang: "", text: "one\ntwo" },
      { kind: "paragraph", inlines: [{ type: "text", text: "three" }] },
    ]);
    expect(code.sel).toEqual(range(0, 1, 0, 6));
    const back = setLineKind(code.lines, code.sel, "codeBlock");
    expect(show(back)).toBe("one\n\ntwo\n\nthree");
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
    expect(show(linked)).toBe("[Hello](https://scope.dev) world");
    expect(activeFormat(linked.lines, at(0, 3)).href).toBe("https://scope.dev");
    expect(show(setLink(linked.lines, at(0, 3), null))).toBe("Hello world");
    expect(setLink(doc, range(0, 0, 0, 5), "javascript:void(0)").lines).toBe(doc);

    // Text typed inside a link stays in it; text typed right after it does not.
    expect(show(insertText(linked.lines, at(0, 2), "y"))).toBe("[Heyllo](https://scope.dev) world");
    expect(show(insertText(linked.lines, at(0, 5), "!"))).toBe("[Hello](https://scope.dev)! world");
  });

  test("typed text takes the marks before the caret unless marks are given", () => {
    const doc = lines("**Bold** text");
    expect(show(insertText(doc, at(0, 4), "er"))).toBe("**Bolder** text");
    expect(show(insertText(doc, at(0, 4), "er", {}))).toBe("**Bold**er text");
    expect(show(insertText(lines("plain"), at(0, 5), "!", { bold: true }))).toBe("plain**!**");
  });

  test("inserts page links and images at the caret", () => {
    const doc = lines("Read more here.");
    const withLink = insertPageLink(doc, { line: 0, offset: 10 }, "page0002");
    expect(show(withLink)).toBe("Read more [[page:page0002]] here.");

    const withImage = insertImage(withLink.lines, { line: 0, offset: 9 }, "img00001");
    expect(withImage.lines.map((line) => line.kind)).toEqual(["paragraph", "image", "paragraph"]);
    expect(withImage.sel).toEqual(at(2, 0));
  });

  test("pastes one paragraph into the line and several lines around the caret", () => {
    const doc = lines("ABCD");
    const inline = insertLines(doc, at(0, 2), lines("**x**"));
    expect(show(inline)).toBe("AB**x**CD");

    const many = insertLines(doc, at(0, 2), lines("one\n\n- two\n- three"));
    expect(show(many)).toBe("ABone\n\n- two\n- threeCD");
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
    expect(show(cut)).toBe("```\nco\n```\n\n[site](https://example.com)\n\n```\nmore\n```");
    expect(cut.sel).toEqual(at(0, 2));

    // An empty paragraph next to a code block is removed instead.
    const spaced = lines("```\ncode\n```\n\nx");
    spaced[1] = { kind: "paragraph", inlines: [] };
    expect(show(backspaceAtLineStart(spaced, { line: 1, offset: 0 }))).toBe("```\ncode\n```");
  });

  test("deleting the last dividers leaves the caret in the text before them", () => {
    const doc = lines("Text\n\n---\n\n---");
    const edit = deleteRange(doc, { line: 1, offset: 0 }, { line: 2, offset: 1 });
    expect(show(edit)).toBe("Text");
    expect(edit.sel).toEqual(at(0, 4));
  });

  test("lines pasted at the start of a heading leave the heading a heading", () => {
    const edit = insertLines(lines("# Title"), at(0, 0), lines("one\n\ntwo"));
    expect(show(edit)).toBe("one\n\n# twoTitle");
  });

  test("a triple-click selection stops at the end of the selected line", () => {
    const doc = lines("One\n\nTwo");
    expect(trimTrailingLineStart(doc, range(0, 0, 1, 0))).toEqual(range(0, 0, 0, 3));
    // Selecting only the line break still reaches the next line, so it can be deleted.
    expect(trimTrailingLineStart(doc, range(0, 3, 1, 0))).toEqual(range(0, 3, 1, 0));
  });
});

describe("notebook clipboard", () => {
  test("copied lines go out as plain text, one line of text per line", () => {
    const doc = lines(
      "# Title\n\nSee **bold** [[page:page0002]] and [site](https://scope.dev)\n\n- one\n- two\n\n```\na < b\n```\n\n---\n\n![Rings](canvas-image:img00001)",
    );
    const copied = sliceLines(doc, range(0, 0, doc.length - 1, 1));
    expect(linesToPlainText(copied, () => "Saturn")).toBe(
      "Title\nSee bold Saturn and site\none\ntwo\na < b\n---\nRings",
    );
  });

  test("pasted text becomes one paragraph per line and is not read as Markdown or HTML", () => {
    const pasted = plainTextToLines("# Not a heading\r\n\r\n**plain** <b>text</b>\n- item");
    expect(pasted.map((line) => line.kind)).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(linesToPlainText(pasted, () => "")).toBe(
      "# Not a heading\n**plain** <b>text</b>\n- item",
    );
  });
});
