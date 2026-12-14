import {
  clampImageWidth,
  isSafeHref,
  normalizeInlines,
  type ImageFloat,
  type Inline,
  type TextRun,
} from "../blocks.ts";
import {
  atomSel,
  caret,
  comparePos,
  emptyParagraph,
  inlineLength,
  inlinesText,
  isAtom,
  isCode,
  isCollapsed,
  isRich,
  isText,
  lineLength,
  lineText,
  selRange,
  selectedAtom,
  sliceInlines,
  spliceInlines,
  type CodeLine,
  type Line,
  type Marks,
  type Pos,
  type RichKind,
  type RichLine,
  type Sel,
  type TextLine,
  withoutIds,
} from "./lines.ts";

/** The lines after an edit and where the selection goes. Unchanged lines keep their identity. */
export type Edit = { lines: Line[]; sel: Sel };

export type ActiveFormatState = {
  bold: boolean;
  italic: boolean;
  href: string | null;
  blockType:
    | "paragraph"
    | "heading"
    | "bulletList"
    | "orderedList"
    | "blockquote"
    | "codeBlock"
    | "divider"
    | "imageBlock";
  headingLevel: 1 | 2 | 3 | null;
};

export type BlockTargetKind =
  | "paragraph"
  | "h1"
  | "h2"
  | "h3"
  | "bulletList"
  | "orderedList"
  | "blockquote"
  | "codeBlock"
  | "divider";

const RICH_TARGET: Record<Exclude<BlockTargetKind, "codeBlock" | "divider">, RichKind> = {
  paragraph: "paragraph",
  h1: "h1",
  h2: "h2",
  h3: "h3",
  bulletList: "bullet",
  orderedList: "ordered",
  blockquote: "quote",
};

function replaceLines(lines: Line[], index: number, count: number, ...next: Line[]): Line[] {
  const out = lines.slice();
  out.splice(index, count, ...next);
  return out;
}

// Saved code can hold Windows line ends, and a line of rich text can hold no line end at all.
const ROW_END = /\r\n?|\n/;

function oneLine(text: string): string {
  return text.replace(new RegExp(ROW_END, "g"), " ");
}

function textRun(text: string, marks: Marks = {}): Inline[] {
  return text ? [{ type: "text", text, ...marks }] : [];
}

/** A line that an edit changed but that is still the same block, so it keeps the block's ID. */
function same<T extends Line>(from: Line, next: T): T {
  return from.id === undefined ? next : { ...next, id: from.id };
}

function sliceLine(line: TextLine, start: number, end: number): TextLine {
  return isRich(line)
    ? { ...line, inlines: sliceInlines(line.inlines, start, end) }
    : { ...line, text: line.text.slice(start, end) };
}

/** Joins `b` onto the end of `a`. The result keeps the kind of `a`. */
function joinLines(a: TextLine, b: TextLine): TextLine {
  if (isRich(a)) {
    const tail = isRich(b) ? b.inlines : textRun(oneLine(b.text));
    return { ...a, inlines: normalizeInlines([...a.inlines, ...tail]) };
  }
  return { ...a, text: a.text + lineText(b) };
}

/** One line per row of a code block. The first row is still the block the code was. */
function codeRows(line: CodeLine, kind: RichKind): RichLine[] {
  return line.text.split(ROW_END).map((row, i) => {
    const next: RichLine = { kind, inlines: textRun(row) };
    return i === 0 ? same(line, next) : next;
  });
}

function inlineAt(inlines: readonly Inline[], offset: number): Inline | undefined {
  let pos = 0;
  for (const node of inlines) {
    const len = node.type === "pageLink" ? 1 : node.text.length;
    if (offset < pos + len) return node;
    pos += len;
  }
  return undefined;
}

/**
 * The marks that text typed at `offset` gets: those of the character before the caret, or of
 * the first character at the start of a line. A link is only continued inside it, so typing
 * right after a link is plain text again.
 */
export function marksAt(inlines: readonly Inline[], offset: number): Marks {
  const prev = offset > 0 ? inlineAt(inlines, offset - 1) : undefined;
  const next = inlineAt(inlines, offset);
  const source = offset > 0 ? prev : next;
  if (!source || source.type !== "text") return {};
  const marks: Marks = {};
  if (source.bold) marks.bold = true;
  if (source.italic) marks.italic = true;
  if (prev?.type === "text" && next?.type === "text" && prev.href && prev.href === next.href) {
    marks.href = prev.href;
  }
  return marks;
}

/**
 * What is left of the first and last line of a deleted range. Text is never moved into or
 * out of a code block: that would drop its formatting or its rows. Those two lines stay
 * apart, and an emptied paragraph next to the code block goes.
 */
function joinAcross(head: TextLine, tail: TextLine): Line[] {
  if (isCode(head) === isCode(tail)) return [joinLines(head, tail)];
  if (lineLength(head) === 0 && isRich(head)) return [tail];
  if (lineLength(tail) === 0 && isRich(tail)) return [head];
  return [head, tail];
}

/** Removes dividers and images and puts the caret in the text next to where they were. */
function removeAtoms(lines: Line[], index: number, count: number): Edit {
  const next = replaceLines(lines, index, count);
  if (isText(next[index])) return { lines: next, sel: caret({ line: index, offset: 0 }) };
  if (isText(next[index - 1])) return { lines: next, sel: caret(endOf(next, index - 1)) };
  next.splice(index, 0, emptyParagraph());
  return { lines: next, sel: caret({ line: index, offset: 0 }) };
}

/** Removes everything between two positions and joins what is left of the two end lines. */
export function deleteRange(lines: Line[], a: Pos, b: Pos): Edit {
  const [from, to] = comparePos(a, b) <= 0 ? [a, b] : [b, a];
  if (comparePos(from, to) === 0) return { lines, sel: caret(from) };
  const first = lines[from.line]!;
  const last = lines[to.line]!;

  if (from.line === to.line) {
    if (isAtom(first)) return removeAtoms(lines, from.line, 1);
    const next = joinLines(
      sliceLine(first, 0, from.offset),
      sliceLine(first, to.offset, lineLength(first)),
    );
    return { lines: replaceLines(lines, from.line, 1, next), sel: caret(from) };
  }

  // A divider or image at either end goes only when the selection covers it.
  const head = isAtom(first)
    ? from.offset === 0
      ? null
      : first
    : sliceLine(first, 0, from.offset);
  const tail = isAtom(last)
    ? to.offset === 1
      ? null
      : last
    : sliceLine(last, to.offset, lineLength(last));

  const count = to.line - from.line + 1;
  if (!head && !tail) return removeAtoms(lines, from.line, count);
  let merged: Line[];
  let pos: Pos;
  if (head && isText(head)) {
    merged = tail && isText(tail) ? joinAcross(head, tail) : tail ? [head, tail] : [head];
    pos = from;
  } else if (head) {
    merged = tail ? [head, tail] : [head];
    pos =
      tail && isText(tail) ? { line: from.line + 1, offset: 0 } : { line: from.line, offset: 1 };
  } else {
    merged = [tail!];
    pos = { line: from.line, offset: 0 };
  }
  return {
    lines: replaceLines(lines, from.line, count, ...merged),
    sel: caret(pos),
  };
}

function deleteSel(lines: Line[], sel: Sel): Edit {
  return isCollapsed(sel) ? { lines, sel } : deleteRange(lines, sel.anchor, sel.focus);
}

/**
 * Clears the selection before text goes in. A selected divider or image is kept and the
 * caret moves after it, so a stray key press never deletes a picture.
 */
function collapseForInsert(lines: Line[], sel: Sel): Edit {
  const atom = selectedAtom(lines, sel);
  return atom === null ? deleteSel(lines, sel) : { lines, sel: caret({ line: atom, offset: 1 }) };
}

/** Types `text` over the selection. `marks` overrides the marks taken from the caret. */
export function insertText(lines: Line[], sel: Sel, text: string, marks?: Marks | null): Edit {
  const start = collapseForInsert(lines, sel);
  const pos = start.sel.focus;
  const line = start.lines[pos.line]!;

  if (isAtom(line)) {
    const inlines = normalizeInlines(textRun(oneLine(text), marks ?? {}));
    const at = pos.offset === 0 ? pos.line : pos.line + 1;
    return {
      lines: replaceLines(start.lines, at, 0, { kind: "paragraph", inlines }),
      sel: caret({ line: at, offset: inlineLength(inlines) }),
    };
  }
  if (isCode(line)) {
    const clean = text.replace(/\r\n?/g, "\n");
    const next = {
      ...line,
      text: line.text.slice(0, pos.offset) + clean + line.text.slice(pos.offset),
    };
    return {
      lines: replaceLines(start.lines, pos.line, 1, next),
      sel: caret({ line: pos.line, offset: pos.offset + clean.length }),
    };
  }
  const clean = oneLine(text);
  const run = textRun(clean, marks ?? marksAt(line.inlines, pos.offset));
  const inlines = spliceInlines(line.inlines, pos.offset, pos.offset, run);
  return {
    lines: replaceLines(start.lines, pos.line, 1, { ...line, inlines }),
    sel: caret({ line: pos.line, offset: pos.offset + clean.length }),
  };
}

/** Enter: splits the line at the caret, or leaves a list, quote or code block. */
export function splitLine(lines: Line[], sel: Sel): Edit {
  const atom = selectedAtom(lines, sel);
  if (atom !== null) {
    return {
      lines: replaceLines(lines, atom + 1, 0, emptyParagraph()),
      sel: caret({ line: atom + 1, offset: 0 }),
    };
  }
  const start = deleteSel(lines, sel);
  const pos = start.sel.focus;
  const line = start.lines[pos.line]!;

  if (isAtom(line)) {
    const at = pos.offset === 0 ? pos.line : pos.line + 1;
    return {
      lines: replaceLines(start.lines, at, 0, emptyParagraph()),
      sel: caret({ line: pos.offset === 0 ? pos.line + 1 : at, offset: 0 }),
    };
  }

  if (isCode(line)) {
    // Enter on an empty last row leaves the code block.
    if (pos.offset === line.text.length && line.text.endsWith("\n")) {
      return {
        lines: replaceLines(
          start.lines,
          pos.line,
          1,
          { ...line, text: line.text.slice(0, -1) },
          emptyParagraph(),
        ),
        sel: caret({ line: pos.line + 1, offset: 0 }),
      };
    }
    return insertText(start.lines, start.sel, "\n");
  }

  const len = inlineLength(line.inlines);
  if (len === 0 && line.kind !== "paragraph") {
    return {
      lines: replaceLines(start.lines, pos.line, 1, same(line, emptyParagraph())),
      sel: caret({ line: pos.line, offset: 0 }),
    };
  }
  const fence = /^```([A-Za-z0-9_+-]*)$/.exec(inlinesText(line.inlines));
  if (line.kind === "paragraph" && fence && line.inlines.every((n) => n.type === "text")) {
    return {
      lines: replaceLines(
        start.lines,
        pos.line,
        1,
        same(line, { kind: "code", lang: fence[1]!, text: "" }),
      ),
      sel: caret({ line: pos.line, offset: 0 }),
    };
  }

  const before = sliceInlines(line.inlines, 0, pos.offset);
  const after = sliceInlines(line.inlines, pos.offset, len);
  const isHeading = line.kind === "h1" || line.kind === "h2" || line.kind === "h3";
  const next = { line: pos.line + 1, offset: 0 };
  // Enter at the start of a heading pushes the heading down; anywhere else the text after
  // the caret continues as a paragraph.
  if (isHeading && pos.offset === 0) {
    return { lines: replaceLines(start.lines, pos.line, 0, emptyParagraph()), sel: caret(next) };
  }
  const first: RichLine = { kind: line.kind, inlines: before };
  const second: RichLine = { kind: isHeading ? "paragraph" : line.kind, inlines: after };
  // The half that holds the text is still the block the line was.
  const halves =
    before.length || !after.length ? [same(line, first), second] : [first, same(line, second)];
  return { lines: replaceLines(start.lines, pos.line, 1, ...halves), sel: caret(next) };
}

/** Backspace with the caret at the start of a line. */
export function backspaceAtLineStart(lines: Line[], pos: Pos): Edit {
  const line = lines[pos.line]!;
  const here = caret({ line: pos.line, offset: 0 });

  if (isRich(line) && line.kind !== "paragraph") {
    return {
      lines: replaceLines(lines, pos.line, 1, { ...line, kind: "paragraph" }),
      sel: here,
    };
  }
  if (isCode(line)) {
    return { lines: replaceLines(lines, pos.line, 1, ...codeRows(line, "paragraph")), sel: here };
  }
  const prev = lines[pos.line - 1];
  if (!prev) return { lines, sel: here };

  if (isAtom(line)) {
    return { lines, sel: isAtom(prev) ? atomSel(pos.line - 1) : caret(endOf(lines, pos.line - 1)) };
  }
  // The first Backspace selects a divider or image; the next one deletes it.
  if (isAtom(prev)) {
    const emptyLine = line.inlines.length === 0;
    return {
      lines: emptyLine ? replaceLines(lines, pos.line, 1) : lines,
      sel: atomSel(pos.line - 1),
    };
  }
  if (isRich(prev) && prev.inlines.length === 0) {
    return {
      lines: replaceLines(lines, pos.line - 1, 1),
      sel: caret({ line: pos.line - 1, offset: 0 }),
    };
  }
  // A paragraph is not pulled into the code block above it; the caret just moves there.
  if (isCode(prev)) {
    return {
      lines: line.inlines.length === 0 ? replaceLines(lines, pos.line, 1) : lines,
      sel: caret(endOf(lines, pos.line - 1)),
    };
  }
  return {
    lines: replaceLines(lines, pos.line - 1, 2, joinLines(prev, line)),
    sel: caret({ line: pos.line - 1, offset: lineLength(prev) }),
  };
}

/** Delete with the caret at the end of a line. */
export function deleteAtLineEnd(lines: Line[], pos: Pos): Edit {
  const line = lines[pos.line]!;
  const next = lines[pos.line + 1];
  if (!next) return { lines, sel: caret(pos) };

  if (isAtom(line)) {
    return {
      lines,
      sel: isAtom(next) ? atomSel(pos.line + 1) : caret({ line: pos.line + 1, offset: 0 }),
    };
  }
  const emptyLine = isRich(line) && line.inlines.length === 0;
  if (isAtom(next)) {
    return emptyLine
      ? { lines: replaceLines(lines, pos.line, 1), sel: atomSel(pos.line) }
      : { lines, sel: atomSel(pos.line + 1) };
  }
  if (emptyLine) {
    return { lines: replaceLines(lines, pos.line, 1), sel: caret({ line: pos.line, offset: 0 }) };
  }
  // Text is not moved into or out of a code block; the caret just moves to the next line.
  if (isCode(line) !== isCode(next)) {
    const emptyNext = isRich(next) && next.inlines.length === 0;
    return emptyNext
      ? { lines: replaceLines(lines, pos.line + 1, 1), sel: caret(pos) }
      : { lines, sel: caret({ line: pos.line + 1, offset: 0 }) };
  }
  return { lines: replaceLines(lines, pos.line, 2, joinLines(line, next)), sel: caret(pos) };
}

function endOf(lines: Line[], line: number): Pos {
  return { line, offset: lineLength(lines[line]!) };
}

type RichRange = { line: number; start: number; end: number };

/** The selected part of every rich line the selection touches. */
function richRanges(lines: Line[], sel: Sel): RichRange[] {
  const { from, to } = selRange(sel);
  const out: RichRange[] = [];
  for (let i = from.line; i <= to.line; i++) {
    const line = lines[i];
    if (!isRich(line)) continue;
    const start = i === from.line ? from.offset : 0;
    const end = i === to.line ? to.offset : inlineLength(line.inlines);
    if (end > start) out.push({ line: i, start, end });
  }
  return out;
}

function selectedRuns(lines: Line[], ranges: RichRange[]): TextRun[] {
  return ranges
    .flatMap((r) => sliceInlines((lines[r.line] as RichLine).inlines, r.start, r.end))
    .filter((n): n is TextRun => n.type === "text");
}

function mapRuns(lines: Line[], ranges: RichRange[], change: (run: TextRun) => TextRun): Line[] {
  const out = lines.slice();
  for (const r of ranges) {
    const line = out[r.line] as RichLine;
    const middle = sliceInlines(line.inlines, r.start, r.end).map((n) =>
      n.type === "text" ? change(n) : n,
    );
    out[r.line] = { ...line, inlines: spliceInlines(line.inlines, r.start, r.end, middle) };
  }
  return out;
}

/** Turns bold or italic on for the selection, or off when all of it has it. */
export function toggleMark(lines: Line[], sel: Sel, mark: "bold" | "italic"): Edit {
  const ranges = richRanges(lines, sel);
  const runs = selectedRuns(lines, ranges);
  if (!runs.length) return { lines, sel };
  const allHave = runs.every((run) => Boolean(run[mark]));
  const next = mapRuns(lines, ranges, (run) => {
    const changed: TextRun = { ...run };
    if (allHave) delete changed[mark];
    else changed[mark] = true;
    return changed;
  });
  return { lines: next, sel };
}

/** The whole link around a caret that sits inside or at the edge of one. */
function linkAround(lines: Line[], pos: Pos): Sel | null {
  const line = lines[pos.line];
  if (!isRich(line)) return null;
  const hrefAt = (offset: number) => {
    const node = offset >= 0 ? inlineAt(line.inlines, offset) : undefined;
    return node?.type === "text" ? node.href : undefined;
  };
  const href = hrefAt(pos.offset - 1) ?? hrefAt(pos.offset);
  if (!href) return null;
  let start = pos.offset;
  let end = pos.offset;
  while (start > 0 && hrefAt(start - 1) === href) start--;
  while (hrefAt(end) === href) end++;
  return { anchor: { line: pos.line, offset: start }, focus: { line: pos.line, offset: end } };
}

/** Sets or clears the link on the selection. An unsafe URL changes nothing. */
export function setLink(lines: Line[], sel: Sel, href: string | null): Edit {
  const trimmed = href?.trim() ?? "";
  if (trimmed && !isSafeHref(trimmed)) return { lines, sel };

  let target = sel;
  if (isCollapsed(sel)) {
    const around = linkAround(lines, sel.focus);
    if (around) {
      target = around;
    } else {
      // No text is selected and the caret is not in a link: the URL becomes the link text.
      const line = lines[sel.focus.line];
      if (!trimmed || !isRich(line)) return { lines, sel };
      const { offset } = sel.focus;
      const inlines = spliceInlines(
        line.inlines,
        offset,
        offset,
        textRun(trimmed, { href: trimmed }),
      );
      return {
        lines: replaceLines(lines, sel.focus.line, 1, { ...line, inlines }),
        sel: caret({ line: sel.focus.line, offset: offset + trimmed.length }),
      };
    }
  }
  const next = mapRuns(lines, richRanges(lines, target), (run) => {
    const changed: TextRun = { ...run };
    if (trimmed) changed.href = trimmed;
    else delete changed.href;
    return changed;
  });
  return { lines: next, sel };
}

/**
 * Changes the kind of every line the selection touches. Choosing the kind the lines already
 * have turns them back into paragraphs. Neighbouring lines become one code block, and a code
 * block becomes one line per row. Dividers and images in the selection stay as they are.
 */
export function setLineKind(lines: Line[], sel: Sel, target: BlockTargetKind): Edit {
  const { from, to } = selRange(sel);

  if (target === "divider") {
    const current = lines[to.line];
    const replace = isCollapsed(sel) && isRich(current) && current.inlines.length === 0;
    const at = replace ? to.line : to.line + 1;
    const inserted: Line[] = isText(lines[to.line + 1])
      ? [{ kind: "divider" }]
      : [{ kind: "divider" }, emptyParagraph()];
    return {
      lines: replaceLines(lines, at, replace ? 1 : 0, ...inserted),
      sel: caret({ line: at + 1, offset: 0 }),
    };
  }

  const selected = lines.slice(from.line, to.line + 1).filter(isText);
  if (!selected.length) return { lines, sel };
  const toCode = target === "codeBlock" && !selected.every(isCode);
  const richKind: RichKind =
    target === "codeBlock" ||
    selected.every((line) => isRich(line) && line.kind === RICH_TARGET[target])
      ? "paragraph"
      : RICH_TARGET[target];

  const out: Line[] = [];
  // For each old line, where one of its offsets ends up.
  const moved: ((offset: number) => Pos)[] = [];
  let merging: { index: number; first: Line; lang: string; text: string } | null = null;

  lines.forEach((line, i) => {
    if (i < from.line || i > to.line || isAtom(line)) {
      merging = null;
      const index = out.length;
      out.push(line);
      moved[i] = (offset) => ({ line: index, offset });
      return;
    }
    if (toCode) {
      const text = lineText(line);
      const before = (offset: number) =>
        isRich(line) ? inlinesText(sliceInlines(line.inlines, 0, offset)).length : offset;
      if (merging) {
        const base = merging.text.length + 1;
        merging.text += `\n${text}`;
        const { index } = merging;
        moved[i] = (offset) => ({ line: index, offset: base + before(offset) });
      } else {
        merging = { index: out.length, first: line, lang: isCode(line) ? line.lang : "", text };
        const { index } = merging;
        moved[i] = (offset) => ({ line: index, offset: before(offset) });
      }
      out[merging.index] = same(merging.first, {
        kind: "code",
        lang: merging.lang,
        text: merging.text,
      });
      return;
    }
    const base = out.length;
    if (isRich(line)) {
      out.push({ ...line, kind: richKind });
      moved[i] = (offset) => ({ line: base, offset });
      return;
    }
    out.push(...codeRows(line, richKind));
    moved[i] = (offset) => {
      const rows = line.text.slice(0, offset).split(ROW_END);
      return { line: base + rows.length - 1, offset: rows.at(-1)!.length };
    };
  });

  const move = (pos: Pos) => moved[pos.line]!(pos.offset);
  return { lines: out, sel: { anchor: move(sel.anchor), focus: move(sel.focus) } };
}

/**
 * Markdown shortcuts typed at the start of a paragraph: `# `, `- `, `1. `, `> `, `---` and
 * "``` ". `pos` is the caret right after the shortcut. Returns null when nothing matches.
 */
export function applyInputRule(lines: Line[], pos: Pos): Edit | null {
  const line = lines[pos.line];
  if (!isRich(line) || line.kind !== "paragraph") return null;
  const head = sliceInlines(line.inlines, 0, pos.offset);
  if (head.some((n) => n.type !== "text")) return null;
  const before = inlinesText(head);
  const total = inlineLength(line.inlines);
  const here = caret({ line: pos.line, offset: 0 });
  const to = (kind: RichKind): Edit => ({
    lines: replaceLines(lines, pos.line, 1, {
      ...line,
      kind,
      inlines: sliceInlines(line.inlines, pos.offset, total),
    }),
    sel: here,
  });

  const heading = /^(#{1,3}) $/.exec(before);
  if (heading) return to(`h${heading[1]!.length as 1 | 2 | 3}`);
  if (/^[-*] $/.test(before)) return to("bullet");
  if (/^1\. $/.test(before)) return to("ordered");
  if (/^> $/.test(before)) return to("quote");
  if (pos.offset !== total) return null;
  if (before === "---") {
    return {
      lines: replaceLines(lines, pos.line, 1, { kind: "divider" }, same(line, emptyParagraph())),
      sel: caret({ line: pos.line + 1, offset: 0 }),
    };
  }
  const fence = /^```([A-Za-z0-9_+-]*) $/.exec(before);
  if (fence) {
    return {
      lines: replaceLines(
        lines,
        pos.line,
        1,
        same(line, { kind: "code", lang: fence[1]!, text: "" }),
      ),
      sel: here,
    };
  }
  return null;
}

/** Pastes lines over the selection. One pasted paragraph goes into the current line. */
export function insertLines(lines: Line[], sel: Sel, content: readonly Line[]): Edit {
  if (!content.length) return { lines, sel };
  // Pasted lines are new blocks, wherever they were copied from.
  const pasted = withoutIds(content);
  const start = collapseForInsert(lines, sel);
  const pos = start.sel.focus;
  const current = start.lines[pos.line]!;

  if (isCode(current)) {
    const text = pasted.map((line) => (isText(line) ? lineText(line) : "")).join("\n");
    return insertText(start.lines, start.sel, text);
  }
  if (isAtom(current)) {
    const at = pos.offset === 0 ? pos.line : pos.line + 1;
    const next = replaceLines(start.lines, at, 0, ...pasted);
    return { lines: next, sel: caret(endOf(next, at + pasted.length - 1)) };
  }

  const only = pasted[0]!;
  if (pasted.length === 1 && isRich(only) && only.kind === "paragraph") {
    // Plain pasted text takes the marks around the caret, like typed text does.
    const inherited = marksAt(current.inlines, pos.offset);
    const styled = only.inlines.map((n) =>
      n.type === "text" && !n.bold && !n.italic && !n.href ? { ...inherited, ...n } : n,
    );
    const inlines = spliceInlines(current.inlines, pos.offset, pos.offset, styled);
    return {
      lines: replaceLines(start.lines, pos.line, 1, { ...current, inlines }),
      sel: caret({ line: pos.line, offset: pos.offset + inlineLength(styled) }),
    };
  }

  const head = sliceInlines(current.inlines, 0, pos.offset);
  const tail = sliceInlines(current.inlines, pos.offset, inlineLength(current.inlines));
  const middle = pasted.slice();
  const out: Line[] = [];
  // Text before the caret keeps its line and takes the first pasted line onto its end.
  if (head.length) {
    const first = middle[0];
    if (isRich(first)) {
      middle.shift();
      out.push({ ...current, inlines: normalizeInlines([...head, ...first.inlines]) });
    } else {
      out.push({ ...current, inlines: head });
    }
  }
  out.push(...middle);

  let end = out.length - 1;
  let endOffset = lineLength(out[end]!);
  const lastOut = out[end]!;
  if (tail.length) {
    if (isRich(lastOut)) {
      // The text after the caret keeps its own kind, so a heading stays a heading.
      const kind = lastOut.kind === "paragraph" ? current.kind : lastOut.kind;
      const joined = { ...lastOut, kind, inlines: normalizeInlines([...lastOut.inlines, ...tail]) };
      out[end] = head.length ? joined : same(current, joined);
    } else {
      const rest: RichLine = { kind: current.kind, inlines: tail };
      out.push(head.length ? rest : same(current, rest));
    }
  } else if (isAtom(lastOut)) {
    out.push(emptyParagraph());
    end = out.length - 1;
    endOffset = 0;
  }
  return {
    lines: replaceLines(start.lines, pos.line, 1, ...out),
    sel: caret({ line: pos.line + end, offset: endOffset }),
  };
}

/** Puts a page-link chip at `pos`, with a space after it when text follows directly. */
export function insertPageLink(lines: Line[], pos: Pos, pageId: string): Edit {
  const line = lines[pos.line];
  const chip: Inline = { type: "pageLink", pageId };
  if (!isRich(line)) {
    const at = line && isAtom(line) && pos.offset === 0 ? pos.line : pos.line + 1;
    return {
      lines: replaceLines(lines, at, 0, { kind: "paragraph", inlines: [chip, ...textRun(" ")] }),
      sel: caret({ line: at, offset: 2 }),
    };
  }
  const offset = Math.max(0, Math.min(inlineLength(line.inlines), pos.offset));
  const after = inlineAt(line.inlines, offset);
  const needsSpace = !after || (after.type === "text" && !/^\s/.test(after.text));
  const insert = needsSpace ? [chip, ...textRun(" ")] : [chip];
  return {
    lines: replaceLines(lines, pos.line, 1, {
      ...line,
      inlines: spliceInlines(line.inlines, offset, offset, insert),
    }),
    sel: caret({ line: pos.line, offset: offset + insert.length }),
  };
}

/** Puts an image at `pos`, splitting the line there, and leaves the caret on the text after it. */
export function insertImage(lines: Line[], pos: Pos, imageId: string): Edit {
  const image: Line = { kind: "image", imageId, caption: "" };
  const line = lines[pos.line];
  if (isRich(line)) {
    const before = sliceInlines(line.inlines, 0, pos.offset);
    const after = sliceInlines(line.inlines, pos.offset, inlineLength(line.inlines));
    const rest: RichLine = after.length ? { kind: line.kind, inlines: after } : emptyParagraph();
    const out: Line[] = before.length
      ? [{ ...line, inlines: before }, image, rest]
      : [image, same(line, rest)];
    return {
      lines: replaceLines(lines, pos.line, 1, ...out),
      sel: caret({ line: pos.line + out.length - 1, offset: 0 }),
    };
  }
  const at = line && isAtom(line) && pos.offset === 0 ? pos.line : pos.line + 1;
  const inserted: Line[] = isText(lines[at]) ? [image] : [image, emptyParagraph()];
  return {
    lines: replaceLines(lines, at, 0, ...inserted),
    sel: caret({ line: at + 1, offset: 0 }),
  };
}

export function removeLine(lines: Line[], index: number): Edit {
  const next = replaceLines(lines, index, 1);
  if (!next.length) next.push(emptyParagraph());
  const line = Math.max(0, Math.min(next.length - 1, index - 1));
  const target = next[line]!;
  return { lines: next, sel: isAtom(target) ? atomSel(line) : caret(endOf(next, line)) };
}

export function setImageCaption(lines: Line[], index: number, caption: string): Line[] {
  const line = lines[index];
  return line?.kind === "image" ? replaceLines(lines, index, 1, { ...line, caption }) : lines;
}

/** A change to an image's width or float. `null` takes the setting away. */
export type ImageLayout = { width?: number | null; float?: ImageFloat | null };

export function setImageLayout(lines: Line[], index: number, layout: ImageLayout): Line[] {
  const line = lines[index];
  if (line?.kind !== "image") return lines;
  const next = { ...line };
  if (layout.width === null) delete next.width;
  else if (layout.width !== undefined) next.width = clampImageWidth(layout.width);
  if (layout.float === null) delete next.float;
  else if (layout.float !== undefined) next.float = layout.float;
  if (next.width === line.width && next.float === line.float) return lines;
  return replaceLines(lines, index, 1, next);
}

/** The selected content as lines of its own, for copy and cut. */
export function sliceLines(lines: Line[], sel: Sel): Line[] {
  const { from, to } = selRange(sel);
  const out: Line[] = [];
  for (let i = from.line; i <= to.line; i++) {
    const line = lines[i]!;
    const start = i === from.line ? from.offset : 0;
    const end = i === to.line ? to.offset : lineLength(line);
    if (isAtom(line)) {
      if (start === 0 && end === 1) out.push(line);
    } else if (i > from.line || i < to.line || end > start) {
      out.push(sliceLine(line, start, end));
    }
  }
  return withoutIds(out);
}

/**
 * What the toolbar shows for the selection. `pending` holds marks the person switched on
 * or off with nothing selected; they apply to the next typed text.
 */
export function activeFormat(
  lines: Line[],
  sel: Sel | null,
  pending: Marks | null = null,
): ActiveFormatState {
  const line = sel ? lines[sel.focus.line] : undefined;
  const kind = line?.kind ?? "paragraph";
  const heading = kind === "h1" || kind === "h2" || kind === "h3";
  const block: Pick<ActiveFormatState, "blockType" | "headingLevel"> = {
    blockType: heading
      ? "heading"
      : kind === "bullet"
        ? "bulletList"
        : kind === "ordered"
          ? "orderedList"
          : kind === "quote"
            ? "blockquote"
            : kind === "code"
              ? "codeBlock"
              : kind === "image"
                ? "imageBlock"
                : kind,
    headingLevel: heading ? (Number(kind[1]) as 1 | 2 | 3) : null,
  };
  const none = { bold: false, italic: false, href: null, ...block };
  if (!sel) return none;

  if (isCollapsed(sel)) {
    if (!isRich(line)) return none;
    const marks = pending ?? marksAt(line.inlines, sel.focus.offset);
    const link = linkAround(lines, sel.focus);
    const linked = link ? inlineAt(line.inlines, selRange(link).from.offset) : undefined;
    return {
      bold: Boolean(marks.bold),
      italic: Boolean(marks.italic),
      href: linked?.type === "text" ? (linked.href ?? null) : null,
      ...block,
    };
  }
  const runs = selectedRuns(lines, richRanges(lines, sel));
  if (!runs.length) return none;
  const href = runs[0]!.href;
  return {
    bold: runs.every((run) => Boolean(run.bold)),
    italic: runs.every((run) => Boolean(run.italic)),
    href: href && runs.every((run) => run.href === href) ? href : null,
    ...block,
  };
}
