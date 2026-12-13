import {
  emptyDoc,
  normalizeInlines,
  type Block,
  type Doc,
  type Inline,
  type TextRun,
} from "../doc.ts";

/**
 * The editor works on a flat list of lines, so a selection can start in one line and end in
 * any other. A list item is its own line; `linesToDoc` groups neighbouring items back into
 * the list blocks that the Markdown codec stores.
 */
export type RichKind = "paragraph" | "h1" | "h2" | "h3" | "quote" | "bullet" | "ordered";
export type RichLine = { kind: RichKind; inlines: Inline[] };
export type CodeLine = { kind: "code"; lang: string; text: string };
export type DividerLine = { kind: "divider" };
export type ImageLine = { kind: "image"; imageId: string; caption: string };
export type TextLine = RichLine | CodeLine;
export type AtomLine = DividerLine | ImageLine;
export type Line = TextLine | AtomLine;

/**
 * A caret position. In a rich line the offset counts characters, with a page-link chip
 * counting as one. In a code line it is a string index. A divider or image has two
 * positions: 0 before it and 1 after it.
 */
export type Pos = { line: number; offset: number };
export type Sel = { anchor: Pos; focus: Pos };
export type Marks = Omit<TextRun, "type" | "text">;

export function isRich(line: Line | undefined): line is RichLine {
  return line !== undefined && "inlines" in line;
}

export function isCode(line: Line | undefined): line is CodeLine {
  return line?.kind === "code";
}

export function isText(line: Line | undefined): line is TextLine {
  return isRich(line) || isCode(line);
}

export function isAtom(line: Line | undefined): line is AtomLine {
  return line?.kind === "divider" || line?.kind === "image";
}

export function emptyParagraph(): RichLine {
  return { kind: "paragraph", inlines: [] };
}

export function inlineLength(inlines: readonly Inline[]): number {
  let len = 0;
  for (const node of inlines) len += node.type === "pageLink" ? 1 : node.text.length;
  return len;
}

export function lineLength(line: Line): number {
  if (isRich(line)) return inlineLength(line.inlines);
  if (isCode(line)) return line.text.length;
  return 1;
}

/** The inlines between offsets `start` and `end`. */
export function sliceInlines(inlines: readonly Inline[], start: number, end: number): Inline[] {
  if (end <= start) return [];
  const out: Inline[] = [];
  let pos = 0;
  for (const node of inlines) {
    const len = node.type === "pageLink" ? 1 : node.text.length;
    const nodeEnd = pos + len;
    if (nodeEnd <= start) {
      pos = nodeEnd;
      continue;
    }
    if (pos >= end) break;
    if (node.type === "pageLink") {
      out.push({ type: "pageLink", pageId: node.pageId });
    } else {
      const from = Math.max(0, start - pos);
      const to = Math.min(len, end - pos);
      if (to > from) out.push({ ...node, text: node.text.slice(from, to) });
    }
    pos = nodeEnd;
  }
  return normalizeInlines(out);
}

/** Replaces the inlines between `start` and `end` with `inserted`. */
export function spliceInlines(
  inlines: readonly Inline[],
  start: number,
  end: number,
  inserted: readonly Inline[],
): Inline[] {
  const total = inlineLength(inlines);
  const s = Math.max(0, Math.min(total, start));
  const e = Math.max(s, Math.min(total, end));
  return normalizeInlines([
    ...sliceInlines(inlines, 0, s),
    ...inserted,
    ...sliceInlines(inlines, e, total),
  ]);
}

/** Plain text of inlines. A page-link chip has no text of its own. */
export function inlinesText(inlines: readonly Inline[]): string {
  let out = "";
  for (const node of inlines) if (node.type === "text") out += node.text;
  return out;
}

export function lineText(line: TextLine): string {
  return isRich(line) ? inlinesText(line.inlines) : line.text;
}

export function docToLines(doc: Doc): Line[] {
  const lines: Line[] = [];
  for (const block of doc.blocks) {
    switch (block.type) {
      case "paragraph":
        lines.push({ kind: "paragraph", inlines: block.inlines });
        break;
      case "heading":
        lines.push({ kind: `h${block.level}` as const, inlines: block.inlines });
        break;
      case "blockquote":
        lines.push({ kind: "quote", inlines: block.inlines });
        break;
      case "bulletList":
        for (const item of block.items) lines.push({ kind: "bullet", inlines: item });
        break;
      case "orderedList":
        for (const item of block.items) lines.push({ kind: "ordered", inlines: item });
        break;
      case "codeBlock":
        lines.push({ kind: "code", lang: block.lang, text: block.text });
        break;
      case "divider":
        lines.push({ kind: "divider" });
        break;
      case "imageBlock":
        lines.push({ kind: "image", imageId: block.imageId, caption: block.caption });
        break;
    }
  }
  return lines.length ? lines : [emptyParagraph()];
}

export function linesToDoc(lines: readonly Line[]): Doc {
  const blocks: Block[] = [];
  for (const line of lines) {
    switch (line.kind) {
      case "paragraph":
        blocks.push({ type: "paragraph", inlines: line.inlines });
        break;
      case "h1":
      case "h2":
      case "h3":
        blocks.push({
          type: "heading",
          level: Number(line.kind[1]) as 1 | 2 | 3,
          inlines: line.inlines,
        });
        break;
      case "quote":
        blocks.push({ type: "blockquote", inlines: line.inlines });
        break;
      case "bullet":
      case "ordered": {
        const type = line.kind === "bullet" ? "bulletList" : "orderedList";
        const prev = blocks.at(-1);
        if (prev?.type === type) prev.items.push(line.inlines);
        else blocks.push({ type, items: [line.inlines] });
        break;
      }
      case "code":
        blocks.push({ type: "codeBlock", lang: line.lang, text: line.text });
        break;
      case "divider":
        blocks.push({ type: "divider" });
        break;
      case "image":
        blocks.push({ type: "imageBlock", imageId: line.imageId, caption: line.caption });
        break;
    }
  }
  return blocks.length ? { blocks } : emptyDoc();
}

export function comparePos(a: Pos, b: Pos): number {
  return a.line - b.line || a.offset - b.offset;
}

export function caret(pos: Pos): Sel {
  return { anchor: pos, focus: pos };
}

export function isCollapsed(sel: Sel): boolean {
  return comparePos(sel.anchor, sel.focus) === 0;
}

/** The selection's two ends in document order. */
export function selRange(sel: Sel): { from: Pos; to: Pos } {
  return comparePos(sel.anchor, sel.focus) <= 0
    ? { from: sel.anchor, to: sel.focus }
    : { from: sel.focus, to: sel.anchor };
}

export function sameSel(a: Sel | null, b: Sel | null): boolean {
  if (!a || !b) return a === b;
  return comparePos(a.anchor, b.anchor) === 0 && comparePos(a.focus, b.focus) === 0;
}

export function clampPos(lines: readonly Line[], pos: Pos): Pos {
  const line = Math.max(0, Math.min(lines.length - 1, pos.line));
  const offset = Math.max(0, Math.min(lineLength(lines[line]!), pos.offset));
  return { line, offset };
}

export function clampSel(lines: readonly Line[], sel: Sel): Sel {
  return { anchor: clampPos(lines, sel.anchor), focus: clampPos(lines, sel.focus) };
}

export function endOfDoc(lines: readonly Line[]): Pos {
  const line = lines.length - 1;
  return { line, offset: lineLength(lines[line]!) };
}

/** The selection that covers exactly one divider or image. */
export function atomSel(line: number): Sel {
  return { anchor: { line, offset: 0 }, focus: { line, offset: 1 } };
}

/** The line index when the selection covers exactly one divider or image, else null. */
export function selectedAtom(lines: readonly Line[], sel: Sel): number | null {
  const { from, to } = selRange(sel);
  if (from.line !== to.line || from.offset !== 0 || to.offset !== 1) return null;
  return isAtom(lines[from.line]) ? from.line : null;
}

/**
 * A triple click selects a paragraph and puts the end of the selection at the start of the
 * next line. Deleting that would also join the two lines, so the end moves back to the end
 * of the line the person actually selected.
 */
export function trimTrailingLineStart(lines: readonly Line[], sel: Sel): Sel {
  const { from, to } = selRange(sel);
  if (to.offset !== 0 || to.line <= from.line) return sel;
  const prev = lines[to.line - 1];
  if (!prev) return sel;
  const end: Pos = { line: to.line - 1, offset: lineLength(prev) };
  if (comparePos(from, end) >= 0) return sel;
  return comparePos(sel.anchor, sel.focus) <= 0
    ? { anchor: sel.anchor, focus: end }
    : { anchor: end, focus: sel.focus };
}
