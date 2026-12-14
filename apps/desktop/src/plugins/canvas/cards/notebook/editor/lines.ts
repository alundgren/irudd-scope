import {
  normalizeInlines,
  type Block,
  type CodeContent,
  type DividerContent,
  type ImageContent,
  type Inline,
  type RichContent,
  type RichKind,
  type TextRun,
} from "../blocks.ts";

export type { RichKind };

/**
 * The editor works on the flat list of a page's blocks and calls each one a line, so a
 * selection can start in one line and end in any other. A line an edit just made has no ID
 * yet; `assignIds` names it before the page is shown or saved.
 */
type New<T> = T & { id?: string };
export type RichLine = New<RichContent>;
export type CodeLine = New<CodeContent>;
export type DividerLine = New<DividerContent>;
export type ImageLine = New<ImageContent>;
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

const BLANK_PAGE: Line[] = [emptyParagraph()];

/** The lines the editor shows: a page nobody wrote on has one empty line to type in. */
export function pageLines(blocks: readonly Line[]): Line[] {
  return blocks.length ? (blocks as Line[]) : BLANK_PAGE;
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

/** A text line's characters, with one stand-in per page-link chip so indexes match offsets. */
export function lineChars(line: TextLine): string {
  if (!isRich(line)) return line.text;
  return line.inlines.map((node) => (node.type === "text" ? node.text : "\uFFFC")).join("");
}

/**
 * Names every line that has no ID or repeats an earlier one, as the two halves of a split
 * line do. Lines that already have their own ID are returned as the same objects.
 */
export function assignIds(lines: readonly Line[], newId: () => string): Block[] {
  const seen = new Set<string>();
  return lines.map((line) => {
    const id = line.id !== undefined && !seen.has(line.id) ? line.id : newId();
    seen.add(id);
    return (id === line.id ? line : { ...line, id }) as Block;
  });
}

/** A copy of the lines without IDs, to put somewhere else. */
export function withoutIds(lines: readonly Line[]): Line[] {
  return lines.map(({ id: _id, ...content }) => content as Line);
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

/**
 * Where a selection made in `from` sits in `to`, after someone else changed the page. A
 * position follows its line by ID, so text added above the caret does not move the caret
 * into another line. A line that is gone leaves the position at the same line number.
 */
export function remapSel(from: readonly Line[], to: readonly Line[], sel: Sel): Sel {
  const move = (pos: Pos): Pos => {
    const id = from[pos.line]?.id;
    const found = id === undefined ? -1 : to.findIndex((line) => line.id === id);
    return clampPos(to, { line: found >= 0 ? found : pos.line, offset: pos.offset });
  };
  return { anchor: move(sel.anchor), focus: move(sel.focus) };
}
