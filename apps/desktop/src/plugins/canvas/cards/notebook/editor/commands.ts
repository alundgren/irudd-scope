import {
  emptyDoc,
  isSafeHref,
  normalizeInlines,
  type Block,
  type Doc,
  type Inline,
  type TextRun,
} from "../doc.ts";

export type BlockAddress = {
  blockIndex: number;
  itemIndex?: number;
};

export type DocPoint = BlockAddress & {
  offset: number;
};

export type DocRange = BlockAddress & {
  start: number;
  end: number;
};

export type ActiveFormatState = {
  bold: boolean;
  italic: boolean;
  code: boolean;
  href: string | null;
  blockType: Block["type"];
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

export function inlineLength(inlines: readonly Inline[]): number {
  let len = 0;
  for (const node of inlines) {
    len += node.type === "pageLink" ? 1 : node.text.length;
  }
  return len;
}

export function getInlinesAt(doc: Doc, addr: BlockAddress): Inline[] | null {
  const block = doc.blocks[addr.blockIndex];
  if (!block) return null;
  if (block.type === "paragraph" || block.type === "heading" || block.type === "blockquote") {
    return block.inlines;
  }
  if (block.type === "bulletList" || block.type === "orderedList") {
    return block.items[addr.itemIndex ?? 0] ?? null;
  }
  return null;
}

export function setInlinesAt(doc: Doc, addr: BlockAddress, nextInlines: readonly Inline[]): Doc {
  const clean = normalizeInlines(nextInlines);
  const blocks = doc.blocks.map((block, index) => {
    if (index !== addr.blockIndex) return block;
    if (block.type === "paragraph" || block.type === "heading" || block.type === "blockquote") {
      return { ...block, inlines: clean };
    }
    if (block.type === "bulletList" || block.type === "orderedList") {
      const targetItem = addr.itemIndex ?? 0;
      return {
        ...block,
        items: block.items.map((item, i) => (i === targetItem ? clean : item)),
      };
    }
    return block;
  });
  return { blocks };
}

/** Slices an Inline[] between logical offsets [start, end). */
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
      if (to > from) {
        out.push({ ...node, text: node.text.slice(from, to) });
      }
    }
    pos = nodeEnd;
  }
  return normalizeInlines(out);
}

/** Replaces logical range [start, end) in `inlines` with `inserted`. */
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

function marksFromRun(run: TextRun | undefined): Omit<TextRun, "type" | "text"> {
  if (!run) return {};
  return {
    ...(run.bold ? { bold: true } : {}),
    ...(run.italic ? { italic: true } : {}),
    ...(run.code ? { code: true } : {}),
    ...(run.href ? { href: run.href } : {}),
  };
}

/** Computes live active formatting state for the current selection range. */
export function activeFormatAt(doc: Doc, range: DocRange | null): ActiveFormatState {
  if (!range) {
    return {
      bold: false,
      italic: false,
      code: false,
      href: null,
      blockType: "paragraph",
      headingLevel: null,
    };
  }
  const block = doc.blocks[range.blockIndex];
  const blockType = block?.type ?? "paragraph";
  const headingLevel = block?.type === "heading" ? block.level : null;
  const inlines = getInlinesAt(doc, range);
  if (!inlines) {
    return { bold: false, italic: false, code: false, href: null, blockType, headingLevel };
  }

  if (range.start === range.end) {
    const probe = range.start > 0 ? range.start - 1 : 0;
    const sample = sliceInlines(inlines, probe, probe + 1);
    const run = sample[0]?.type === "text" ? sample[0] : undefined;
    return {
      bold: Boolean(run?.bold),
      italic: Boolean(run?.italic),
      code: Boolean(run?.code),
      href: run?.href ?? null,
      blockType,
      headingLevel,
    };
  }

  const selected = sliceInlines(inlines, range.start, range.end).filter(
    (n): n is TextRun => n.type === "text",
  );
  if (!selected.length) {
    return { bold: false, italic: false, code: false, href: null, blockType, headingLevel };
  }
  return {
    bold: selected.every((n) => Boolean(n.bold)),
    italic: selected.every((n) => Boolean(n.italic)),
    code: selected.every((n) => Boolean(n.code)),
    href: selected.every((n) => n.href && n.href === selected[0]!.href)
      ? (selected[0]!.href ?? null)
      : null,
    blockType,
    headingLevel,
  };
}

/** Toggles bold, italic, or inline code across a non-collapsed range. */
export function toggleInlineMark(
  doc: Doc,
  range: DocRange,
  mark: "bold" | "italic" | "code",
): { doc: Doc; range: DocRange } {
  const inlines = getInlinesAt(doc, range);
  if (!inlines || range.start === range.end) return { doc, range };
  const middle = sliceInlines(inlines, range.start, range.end);
  const textRuns = middle.filter((n): n is TextRun => n.type === "text");
  const allHave = textRuns.length > 0 && textRuns.every((n) => Boolean(n[mark]));
  const updatedMiddle: Inline[] = middle.map((node) => {
    if (node.type === "pageLink") return node;
    const next: TextRun = { ...node };
    if (allHave) delete next[mark];
    else next[mark] = true;
    return next;
  });
  const nextInlines = spliceInlines(inlines, range.start, range.end, updatedMiddle);
  return { doc: setInlinesAt(doc, range, nextInlines), range };
}

/** Applies or clears a safe external link href on the selected range. */
export function setInlineLink(
  doc: Doc,
  range: DocRange,
  href: string | null,
): { doc: Doc; range: DocRange } {
  const inlines = getInlinesAt(doc, range);
  if (!inlines) return { doc, range };
  const trimmed = href?.trim() ?? "";
  if (trimmed && !isSafeHref(trimmed)) return { doc, range };

  if (range.start === range.end) {
    if (!trimmed) return { doc, range };
    const inserted: Inline[] = [{ type: "text", text: trimmed, href: trimmed }];
    const nextInlines = spliceInlines(inlines, range.start, range.end, inserted);
    return {
      doc: setInlinesAt(doc, range, nextInlines),
      range: { ...range, start: range.start, end: range.start + trimmed.length },
    };
  }

  const middle = sliceInlines(inlines, range.start, range.end).map((node) => {
    if (node.type === "pageLink") return node;
    const next: TextRun = { ...node };
    if (trimmed) next.href = trimmed;
    else delete next.href;
    return next;
  });
  const nextInlines = spliceInlines(inlines, range.start, range.end, middle);
  return { doc: setInlinesAt(doc, range, nextInlines), range };
}

/** Converts the block at `addr` to `target`, or inserts a divider block. */
export function setBlockKind(
  doc: Doc,
  addr: BlockAddress,
  target: BlockTargetKind,
): { doc: Doc; point: DocPoint } {
  const current = doc.blocks[addr.blockIndex];
  if (!current) return { doc, point: { blockIndex: 0, offset: 0 } };

  const currentInlines =
    getInlinesAt(doc, addr) ??
    (current.type === "codeBlock"
      ? current.text
        ? [{ type: "text" as const, text: current.text }]
        : []
      : []);

  const isList = current.type === "bulletList" || current.type === "orderedList";
  const itemIndex = addr.itemIndex ?? 0;

  if (target === "divider") {
    const blocks = [...doc.blocks];
    if (isList) {
      const beforeItems = current.items.slice(0, itemIndex);
      const afterItems = current.items.slice(itemIndex + 1);
      const replacement: Block[] = [];
      if (beforeItems.length) replacement.push({ type: current.type, items: beforeItems });
      if (inlineLength(currentInlines) > 0) {
        replacement.push({ type: "paragraph", inlines: currentInlines });
      }
      replacement.push({ type: "divider" }, { type: "paragraph", inlines: [] });
      const paraIdx = addr.blockIndex + replacement.length - 1;
      if (afterItems.length) replacement.push({ type: current.type, items: afterItems });
      blocks.splice(addr.blockIndex, 1, ...replacement);
      return { doc: { blocks }, point: { blockIndex: paraIdx, offset: 0 } };
    }
    const isEmptyPara = current.type === "paragraph" && inlineLength(current.inlines) === 0;
    if (isEmptyPara) {
      blocks.splice(addr.blockIndex, 1, { type: "divider" }, { type: "paragraph", inlines: [] });
      return { doc: { blocks }, point: { blockIndex: addr.blockIndex + 1, offset: 0 } };
    }
    blocks.splice(addr.blockIndex + 1, 0, { type: "divider" }, { type: "paragraph", inlines: [] });
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex + 2, offset: 0 } };
  }

  // Switching between bulletList and orderedList keeps all items together.
  if (
    isList &&
    ((target === "bulletList" && current.type === "orderedList") ||
      (target === "orderedList" && current.type === "bulletList"))
  ) {
    const blocks = doc.blocks.map((b, i) =>
      i === addr.blockIndex ? ({ type: target, items: current.items } satisfies Block) : b,
    );
    return {
      doc: { blocks },
      point: { blockIndex: addr.blockIndex, itemIndex, offset: inlineLength(currentInlines) },
    };
  }

  let replacement: Block;
  if (target === "h1" || target === "h2" || target === "h3") {
    const level = target === "h1" ? 1 : target === "h2" ? 2 : 3;
    if (current.type === "heading" && current.level === level) {
      replacement = { type: "paragraph", inlines: currentInlines };
    } else {
      replacement = { type: "heading", level, inlines: currentInlines };
    }
  } else if (target === "bulletList") {
    replacement =
      current.type === "bulletList"
        ? { type: "paragraph", inlines: currentInlines }
        : { type: "bulletList", items: [currentInlines] };
  } else if (target === "orderedList") {
    replacement =
      current.type === "orderedList"
        ? { type: "paragraph", inlines: currentInlines }
        : { type: "orderedList", items: [currentInlines] };
  } else if (target === "blockquote") {
    replacement =
      current.type === "blockquote"
        ? { type: "paragraph", inlines: currentInlines }
        : { type: "blockquote", inlines: currentInlines };
  } else if (target === "codeBlock") {
    const plain = currentInlines.map((n) => (n.type === "text" ? n.text : "")).join("");
    replacement = { type: "codeBlock", lang: "", text: plain };
  } else {
    replacement = { type: "paragraph", inlines: currentInlines };
  }

  // Splitting out a single list item preserves sibling items before and after it.
  if (isList && replacement.type !== "bulletList" && replacement.type !== "orderedList") {
    const beforeItems = current.items.slice(0, itemIndex);
    const afterItems = current.items.slice(itemIndex + 1);
    const spliced: Block[] = [];
    if (beforeItems.length) spliced.push({ type: current.type, items: beforeItems });
    const targetBlockIndex = addr.blockIndex + spliced.length;
    spliced.push(replacement);
    if (afterItems.length) spliced.push({ type: current.type, items: afterItems });
    const blocks = [...doc.blocks];
    blocks.splice(addr.blockIndex, 1, ...spliced);
    return {
      doc: { blocks },
      point: { blockIndex: targetBlockIndex, offset: inlineLength(currentInlines) },
    };
  }

  const blocks = doc.blocks.map((b, i) => (i === addr.blockIndex ? replacement : b));
  const nextItemIndex =
    replacement.type === "bulletList" || replacement.type === "orderedList"
      ? Math.min(itemIndex, replacement.items.length - 1)
      : undefined;
  return {
    doc: { blocks },
    point: {
      blockIndex: addr.blockIndex,
      ...(nextItemIndex !== undefined ? { itemIndex: nextItemIndex } : {}),
      offset: inlineLength(currentInlines),
    },
  };
}

/**
 * Checks live Markdown input rules at block start (e.g. `# `, `- `, `1. `, `> `, `---`).
 * Returns transformed `{ doc, point }` if a rule matched, or null.
 */
export function applyMarkdownInputRule(
  doc: Doc,
  addr: BlockAddress,
): { doc: Doc; point: DocPoint } | null {
  const block = doc.blocks[addr.blockIndex];
  if (!block || block.type !== "paragraph") return null;
  const first = block.inlines[0];
  if (!first || first.type !== "text") return null;

  const restFrom = (chars: number): Inline[] => {
    const tail = first.text.slice(chars);
    const rest = block.inlines.slice(1);
    return normalizeInlines(tail ? [{ ...first, text: tail }, ...rest] : rest);
  };

  const headingMatch = /^(#{1,3})\s/.exec(first.text);
  if (headingMatch) {
    const level = headingMatch[1]!.length as 1 | 2 | 3;
    const blocks = doc.blocks.map((b, i) =>
      i === addr.blockIndex
        ? ({ type: "heading", level, inlines: restFrom(headingMatch[0].length) } satisfies Block)
        : b,
    );
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex, offset: 0 } };
  }

  if (/^[-*]\s/.test(first.text)) {
    const blocks = doc.blocks.map((b, i) =>
      i === addr.blockIndex ? ({ type: "bulletList", items: [restFrom(2)] } satisfies Block) : b,
    );
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex, itemIndex: 0, offset: 0 } };
  }

  const orderedMatch = /^1\.\s/.exec(first.text);
  if (orderedMatch) {
    const blocks = doc.blocks.map((b, i) =>
      i === addr.blockIndex
        ? ({ type: "orderedList", items: [restFrom(orderedMatch[0].length)] } satisfies Block)
        : b,
    );
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex, itemIndex: 0, offset: 0 } };
  }

  if (/^>\s/.test(first.text)) {
    const blocks = doc.blocks.map((b, i) =>
      i === addr.blockIndex ? ({ type: "blockquote", inlines: restFrom(2) } satisfies Block) : b,
    );
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex, offset: 0 } };
  }

  if (block.inlines.length === 1 && /^---\s*$/.test(first.text)) {
    const blocks = [...doc.blocks];
    blocks.splice(addr.blockIndex, 1, { type: "divider" }, { type: "paragraph", inlines: [] });
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex + 1, offset: 0 } };
  }

  if (block.inlines.length === 1 && /^```([A-Za-z0-9_+-]*)\s$/.test(first.text)) {
    const lang = /^```([A-Za-z0-9_+-]*)\s$/.exec(first.text)?.[1] ?? "";
    const blocks = doc.blocks.map((b, i) =>
      i === addr.blockIndex ? ({ type: "codeBlock", lang, text: "" } satisfies Block) : b,
    );
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex, offset: 0 } };
  }

  return null;
}

/** Inserts an atomic page-link chip at the exact logical `point`. */
export function insertPageLinkAt(
  doc: Doc,
  point: DocPoint,
  pageId: string,
): { doc: Doc; point: DocPoint } {
  const block = doc.blocks[point.blockIndex];
  if (!block) {
    const appended: Block = {
      type: "paragraph",
      inlines: [
        { type: "pageLink", pageId },
        { type: "text", text: " " },
      ],
    };
    return {
      doc: { blocks: [...doc.blocks, appended] },
      point: { blockIndex: doc.blocks.length, offset: 2 },
    };
  }
  const inlines = getInlinesAt(doc, point);
  if (!inlines) {
    const blocks = [...doc.blocks];
    blocks.splice(point.blockIndex + 1, 0, {
      type: "paragraph",
      inlines: [
        { type: "pageLink", pageId },
        { type: "text", text: " " },
      ],
    });
    return {
      doc: { blocks },
      point: { blockIndex: point.blockIndex + 1, offset: 2 },
    };
  }
  const total = inlineLength(inlines);
  const offset = Math.max(0, Math.min(total, point.offset));
  const afterChar = sliceInlines(inlines, offset, offset + 1);
  const needsSpace =
    afterChar.length === 0 || (afterChar[0]!.type === "text" && !/^\s/.test(afterChar[0]!.text));
  const insert: Inline[] = needsSpace
    ? [
        { type: "pageLink", pageId },
        { type: "text", text: " " },
      ]
    : [{ type: "pageLink", pageId }];
  const nextInlines = spliceInlines(inlines, offset, offset, insert);
  return {
    doc: setInlinesAt(doc, point, nextInlines),
    point: { ...point, offset: offset + insert.length },
  };
}

/** Inserts an inline image block at `point` inside the prose flow, preserving surrounding text. */
export function insertImageBlockAt(
  doc: Doc,
  point: DocPoint,
  imageId: string,
  caption = "",
): { doc: Doc; point: DocPoint } {
  const blocks = [...doc.blocks];
  const current = blocks[point.blockIndex];
  const imgBlock: Block = { type: "imageBlock", imageId, caption };

  if (!current) {
    blocks.push(imgBlock, { type: "paragraph", inlines: [] });
    return { doc: { blocks }, point: { blockIndex: blocks.length - 1, offset: 0 } };
  }

  if (current.type === "paragraph") {
    const total = inlineLength(current.inlines);
    if (total === 0) {
      blocks.splice(point.blockIndex, 1, imgBlock, { type: "paragraph", inlines: [] });
      return { doc: { blocks }, point: { blockIndex: point.blockIndex + 1, offset: 0 } };
    }
    const splitAt = Math.max(0, Math.min(total, point.offset));
    const before = sliceInlines(current.inlines, 0, splitAt);
    const after = sliceInlines(current.inlines, splitAt, total);
    const replacement: Block[] = [];
    if (before.length) replacement.push({ type: "paragraph", inlines: before });
    replacement.push(imgBlock);
    replacement.push({ type: "paragraph", inlines: after });
    blocks.splice(point.blockIndex, 1, ...replacement);
    const afterIdx = point.blockIndex + replacement.length - 1;
    return { doc: { blocks }, point: { blockIndex: afterIdx, offset: 0 } };
  }

  const insertIndex = point.blockIndex + 1;
  const needsTrailingPara = !blocks[insertIndex] || blocks[insertIndex]!.type !== "paragraph";
  if (needsTrailingPara) {
    blocks.splice(insertIndex, 0, imgBlock, { type: "paragraph", inlines: [] });
    return { doc: { blocks }, point: { blockIndex: insertIndex + 1, offset: 0 } };
  }
  blocks.splice(insertIndex, 0, imgBlock);
  return { doc: { blocks }, point: { blockIndex: insertIndex + 1, offset: 0 } };
}

/** Handles Enter inside an editable block (split paragraph/heading, continue or exit list). */
export function splitBlockAt(doc: Doc, range: DocRange): { doc: Doc; point: DocPoint } {
  const blocks = [...doc.blocks];
  const current = blocks[range.blockIndex];
  if (!current) return { doc, point: { blockIndex: 0, offset: 0 } };

  if (current.type === "bulletList" || current.type === "orderedList") {
    const itemIndex = range.itemIndex ?? 0;
    const item = current.items[itemIndex] ?? [];
    // Pressing Enter on an empty list item exits the list into a paragraph.
    if (inlineLength(item) === 0 && range.start === 0 && range.end === 0) {
      const beforeItems = current.items.slice(0, itemIndex);
      const afterItems = current.items.slice(itemIndex + 1);
      const replacement: Block[] = [];
      if (beforeItems.length) replacement.push({ type: current.type, items: beforeItems });
      const paraIndex = range.blockIndex + replacement.length;
      replacement.push({ type: "paragraph", inlines: [] });
      if (afterItems.length) replacement.push({ type: current.type, items: afterItems });
      blocks.splice(range.blockIndex, 1, ...replacement);
      return { doc: { blocks }, point: { blockIndex: paraIndex, offset: 0 } };
    }
    const total = inlineLength(item);
    const before = sliceInlines(item, 0, range.start);
    const after = sliceInlines(item, range.end, total);
    const nextItems = [...current.items];
    nextItems.splice(itemIndex, 1, before, after);
    blocks[range.blockIndex] = { type: current.type, items: nextItems };
    return {
      doc: { blocks },
      point: { blockIndex: range.blockIndex, itemIndex: itemIndex + 1, offset: 0 },
    };
  }

  const inlines = getInlinesAt(doc, range);
  if (!inlines) {
    blocks.splice(range.blockIndex + 1, 0, { type: "paragraph", inlines: [] });
    return { doc: { blocks }, point: { blockIndex: range.blockIndex + 1, offset: 0 } };
  }

  const total = inlineLength(inlines);
  const before = sliceInlines(inlines, 0, range.start);
  const after = sliceInlines(inlines, range.end, total);

  if (current.type === "heading") {
    blocks.splice(
      range.blockIndex,
      1,
      { type: "heading", level: current.level, inlines: before },
      { type: "paragraph", inlines: after },
    );
    return { doc: { blocks }, point: { blockIndex: range.blockIndex + 1, offset: 0 } };
  }

  if (current.type === "blockquote") {
    if (inlineLength(inlines) === 0) {
      blocks[range.blockIndex] = { type: "paragraph", inlines: [] };
      return { doc: { blocks }, point: { blockIndex: range.blockIndex, offset: 0 } };
    }
    blocks.splice(
      range.blockIndex,
      1,
      { type: "blockquote", inlines: before },
      { type: "paragraph", inlines: after },
    );
    return { doc: { blocks }, point: { blockIndex: range.blockIndex + 1, offset: 0 } };
  }

  blocks.splice(
    range.blockIndex,
    1,
    { type: "paragraph", inlines: before },
    { type: "paragraph", inlines: after },
  );
  return { doc: { blocks }, point: { blockIndex: range.blockIndex + 1, offset: 0 } };
}

/** Handles Backspace at offset 0 (unwrap heading/quote/list, merge with previous block, or delete void block). */
export function backspaceAtBlockStart(doc: Doc, addr: BlockAddress): { doc: Doc; point: DocPoint } {
  const blocks = [...doc.blocks];
  const current = blocks[addr.blockIndex];
  if (!current) return { doc, point: { blockIndex: 0, offset: 0 } };

  // Unwrap heading or blockquote into a plain paragraph first.
  if (current.type === "heading" || current.type === "blockquote") {
    blocks[addr.blockIndex] = { type: "paragraph", inlines: current.inlines };
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex, offset: 0 } };
  }

  if (current.type === "bulletList" || current.type === "orderedList") {
    const itemIndex = addr.itemIndex ?? 0;
    const item = current.items[itemIndex] ?? [];
    if (itemIndex === 0) {
      const rest = current.items.slice(1);
      const replacement: Block[] = [{ type: "paragraph", inlines: item }];
      if (rest.length) replacement.push({ type: current.type, items: rest });
      blocks.splice(addr.blockIndex, 1, ...replacement);
      return { doc: { blocks }, point: { blockIndex: addr.blockIndex, offset: 0 } };
    }
    const prevItem = current.items[itemIndex - 1]!;
    const joinOffset = inlineLength(prevItem);
    const merged = normalizeInlines([...prevItem, ...item]);
    const nextItems = [...current.items];
    nextItems.splice(itemIndex - 1, 2, merged);
    blocks[addr.blockIndex] = { type: current.type, items: nextItems };
    return {
      doc: { blocks },
      point: { blockIndex: addr.blockIndex, itemIndex: itemIndex - 1, offset: joinOffset },
    };
  }

  if (addr.blockIndex === 0) return { doc, point: { blockIndex: 0, offset: 0 } };

  const prev = blocks[addr.blockIndex - 1]!;
  if (prev.type === "divider" || prev.type === "imageBlock") {
    blocks.splice(addr.blockIndex - 1, 1);
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex - 1, offset: 0 } };
  }

  const currentInlines = getInlinesAt(doc, addr) ?? [];
  if (prev.type === "paragraph" || prev.type === "heading" || prev.type === "blockquote") {
    const joinOffset = inlineLength(prev.inlines);
    blocks.splice(addr.blockIndex - 1, 2, {
      ...prev,
      inlines: normalizeInlines([...prev.inlines, ...currentInlines]),
    });
    return { doc: { blocks }, point: { blockIndex: addr.blockIndex - 1, offset: joinOffset } };
  }

  if (prev.type === "bulletList" || prev.type === "orderedList") {
    const lastIdx = prev.items.length - 1;
    const lastItem = prev.items[lastIdx] ?? [];
    const joinOffset = inlineLength(lastItem);
    const nextItems = [...prev.items];
    nextItems[lastIdx] = normalizeInlines([...lastItem, ...currentInlines]);
    blocks.splice(addr.blockIndex - 1, 2, { type: prev.type, items: nextItems });
    return {
      doc: { blocks },
      point: { blockIndex: addr.blockIndex - 1, itemIndex: lastIdx, offset: joinOffset },
    };
  }

  return { doc, point: { blockIndex: addr.blockIndex - 1, offset: 0 } };
}

/** Inserts sanitized pasted blocks at `range`, splicing single-paragraph pastes inline. */
export function insertBlocksAt(
  doc: Doc,
  range: DocRange,
  pasted: readonly Block[],
): { doc: Doc; point: DocPoint } {
  if (!pasted.length) return { doc, point: { ...range, offset: range.start } };
  const inlines = getInlinesAt(doc, range);
  if (pasted.length === 1 && pasted[0]!.type === "paragraph" && inlines) {
    const insert = pasted[0]!.inlines;
    const sample =
      range.start > 0 ? sliceInlines(inlines, range.start - 1, range.start)[0] : undefined;
    const inherited = sample?.type === "text" ? marksFromRun(sample) : {};
    const styled = insert.map((n) =>
      n.type === "text" && !n.bold && !n.italic && !n.code && !n.href ? { ...inherited, ...n } : n,
    );
    const nextInlines = spliceInlines(inlines, range.start, range.end, styled);
    return {
      doc: setInlinesAt(doc, range, nextInlines),
      point: {
        blockIndex: range.blockIndex,
        ...(range.itemIndex !== undefined ? { itemIndex: range.itemIndex } : {}),
        offset: range.start + inlineLength(insert),
      },
    };
  }

  const blocks = [...doc.blocks];
  const current = blocks[range.blockIndex];
  if (current?.type === "paragraph" && inlineLength(current.inlines) === 0) {
    blocks.splice(range.blockIndex, 1, ...pasted);
    const lastIdx = range.blockIndex + pasted.length - 1;
    const lastInlines = getInlinesAt({ blocks }, { blockIndex: lastIdx });
    return {
      doc: { blocks },
      point: { blockIndex: lastIdx, offset: lastInlines ? inlineLength(lastInlines) : 0 },
    };
  }
  if (current?.type === "paragraph" && inlines) {
    const total = inlineLength(inlines);
    const before = sliceInlines(inlines, 0, range.start);
    const after = sliceInlines(inlines, range.end, total);
    const replacement: Block[] = [];
    if (before.length) replacement.push({ type: "paragraph", inlines: before });
    replacement.push(...pasted);
    const lastPastedIdx = range.blockIndex + replacement.length - 1;
    if (after.length) replacement.push({ type: "paragraph", inlines: after });
    blocks.splice(range.blockIndex, 1, ...replacement);
    const lastInlines = getInlinesAt({ blocks }, { blockIndex: lastPastedIdx });
    return {
      doc: { blocks },
      point: { blockIndex: lastPastedIdx, offset: lastInlines ? inlineLength(lastInlines) : 0 },
    };
  }
  blocks.splice(range.blockIndex + 1, 0, ...pasted);
  const lastIdx = range.blockIndex + pasted.length;
  const lastInlines = getInlinesAt({ blocks }, { blockIndex: lastIdx });
  return {
    doc: { blocks },
    point: { blockIndex: lastIdx, offset: lastInlines ? inlineLength(lastInlines) : 0 },
  };
}

export function removeBlockAt(doc: Doc, blockIndex: number): { doc: Doc; point: DocPoint } {
  const blocks = doc.blocks.filter((_, i) => i !== blockIndex);
  if (!blocks.length) return { doc: emptyDoc(), point: { blockIndex: 0, offset: 0 } };
  const nextIndex = Math.max(0, Math.min(blocks.length - 1, blockIndex - 1));
  const inlines = getInlinesAt({ blocks }, { blockIndex: nextIndex });
  return {
    doc: { blocks },
    point: { blockIndex: nextIndex, offset: inlines ? inlineLength(inlines) : 0 },
  };
}

export function updateImageCaptionAt(doc: Doc, blockIndex: number, caption: string): Doc {
  return {
    blocks: doc.blocks.map((block, i) =>
      i === blockIndex && block.type === "imageBlock" ? { ...block, caption } : block,
    ),
  };
}

export function updateCodeBlockAt(doc: Doc, blockIndex: number, text: string): Doc {
  return {
    blocks: doc.blocks.map((block, i) =>
      i === blockIndex && block.type === "codeBlock" ? { ...block, text } : block,
    ),
  };
}
