import { normalizeInlines, type Inline } from "../blocks.ts";
import {
  isAtom,
  isRich,
  lineLength,
  selRange,
  type Line,
  type Pos,
  type Sel,
  type TextLine,
} from "./lines.ts";

/**
 * The editor's DOM. React renders one element per line, marked with `data-line`; this module
 * fills the text inside a line and maps between DOM points and line positions. A page-link
 * chip counts as one character, and the `<br>` that keeps an empty line open counts as none.
 */

/**
 * Whether an event came from a control inside the page, such as an image's caption or the
 * corner that sizes it.
 */
export function isControl(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('input, textarea, button, select, [role="slider"]') !== null
  );
}

export type PageTitle = { title: string; missing: boolean };
export type ResolvePageTitle = (pageId: string) => PageTitle;

const filled = new WeakMap<HTMLElement, string[]>();

function inlineKey(node: Inline, resolvePageTitle: ResolvePageTitle): string {
  if (node.type === "pageLink") {
    const { title, missing } = resolvePageTitle(node.pageId);
    return `chip\n${node.pageId}\n${title}\n${missing}`;
  }
  return `text\n${node.bold ? "b" : ""}${node.italic ? "i" : ""}\n${node.href ?? ""}`;
}

function buildInline(doc: Document, node: Inline, resolvePageTitle: ResolvePageTitle): Node {
  if (node.type === "pageLink") {
    const { title, missing } = resolvePageTitle(node.pageId);
    const chip = doc.createElement("span");
    chip.className = "nb-link-chip nb-editor-chip";
    chip.contentEditable = "false";
    chip.dataset.pageLink = node.pageId;
    if (missing) chip.dataset.missing = "true";
    chip.textContent = title;
    return chip;
  }
  let dom: Node = doc.createTextNode(node.text);
  const wrap = (tag: string, className?: string) => {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    el.appendChild(dom);
    dom = el;
    return el;
  };
  if (node.italic) wrap("em");
  if (node.bold) wrap("strong");
  if (node.href) {
    const link = wrap("a", "nb-ext-link") as HTMLAnchorElement;
    link.href = node.href;
    link.rel = "noopener noreferrer";
  }
  return dom;
}

function innerText(node: Node): Text | null {
  let current: Node | null = node;
  while (current && current.nodeType !== 3) current = current.firstChild;
  return current as Text | null;
}

/**
 * Draws a text line's content into its element. When only the characters changed, the
 * existing text nodes are updated in place, so typing does not rebuild the line.
 */
export function fillLine(
  el: HTMLElement,
  line: TextLine,
  resolvePageTitle: ResolvePageTitle,
): void {
  const inlines: Inline[] = isRich(line)
    ? normalizeInlines(line.inlines)
    : line.text
      ? [{ type: "text", text: line.text }]
      : [];
  const last = inlines.at(-1);
  // A line needs a trailing <br> when it is empty, ends in a chip, or is code ending in a
  // newline; without it the browser gives the caret no place to sit there.
  const needsBreak =
    !last || last.type === "pageLink" || (!isRich(line) && line.text.endsWith("\n"));
  const keys = inlines.map((node) => inlineKey(node, resolvePageTitle));
  if (needsBreak) keys.push("break");

  const previous = filled.get(el);
  const children = el.childNodes;
  if (
    previous &&
    previous.length === keys.length &&
    children.length === keys.length &&
    previous.every((key, i) => key === keys[i])
  ) {
    inlines.forEach((node, i) => {
      if (node.type !== "text") return;
      const text = innerText(children[i]!);
      if (text && text.data !== node.text) text.data = node.text;
    });
    return;
  }

  const doc = el.ownerDocument;
  const fragment = doc.createDocumentFragment();
  for (const node of inlines) fragment.appendChild(buildInline(doc, node, resolvePageTitle));
  if (needsBreak) fragment.appendChild(doc.createElement("br"));
  el.replaceChildren(fragment);
  filled.set(el, keys);
}

/** Forgets what was drawn, so the next `fillLine` rebuilds the line from scratch. */
export function forgetLine(el: HTMLElement): void {
  filled.delete(el);
}

function isChip(node: Node): node is HTMLElement {
  return node.nodeType === 1 && Boolean((node as HTMLElement).dataset?.pageLink);
}

function domLength(node: Node): number {
  if (node.nodeType === 3) return (node as Text).data.length;
  if (isChip(node)) return 1;
  let total = 0;
  for (const child of Array.from(node.childNodes)) total += domLength(child);
  return total;
}

/** The offset inside a line element of the DOM point (`target`, `targetOffset`). */
function domPointToOffset(lineEl: HTMLElement, target: Node, targetOffset: number): number {
  let offset = 0;
  let found = false;
  const walk = (node: Node) => {
    if (found) return;
    if (node === target) {
      if (node.nodeType === 3) {
        offset += Math.min(targetOffset, (node as Text).data.length);
      } else {
        const children = Array.from(node.childNodes);
        for (let i = 0; i < Math.min(targetOffset, children.length); i++) {
          offset += domLength(children[i]!);
        }
      }
      found = true;
      return;
    }
    if (node.nodeType === 3) {
      offset += (node as Text).data.length;
      return;
    }
    if (isChip(node)) {
      if (node.contains(target)) found = true;
      else offset += 1;
      return;
    }
    for (const child of Array.from(node.childNodes)) {
      walk(child);
      if (found) return;
    }
  };
  walk(lineEl);
  return offset;
}

/** The DOM point inside a line element for an offset. */
function offsetToDomPoint(lineEl: HTMLElement, target: number): { node: Node; offset: number } {
  let remaining = Math.max(0, target);
  const walk = (node: Node): { node: Node; offset: number } | null => {
    if (node.nodeType === 3) {
      const len = (node as Text).data.length;
      if (remaining <= len) return { node, offset: remaining };
      remaining -= len;
      return null;
    }
    if (isChip(node)) {
      const parent = node.parentNode ?? lineEl;
      const index = Array.from(parent.childNodes).indexOf(node);
      if (remaining === 0) return { node: parent, offset: index };
      if (remaining === 1) return { node: parent, offset: index + 1 };
      remaining -= 1;
      return null;
    }
    if (node.nodeName === "BR") return remaining === 0 ? childPoint(node) : null;
    for (const child of Array.from(node.childNodes)) {
      const hit = walk(child);
      if (hit) return hit;
    }
    return null;
  };
  return walk(lineEl) ?? { node: lineEl, offset: lineEl.childNodes.length };
}

function childPoint(node: Node): { node: Node; offset: number } {
  const parent = node.parentNode!;
  return { node: parent, offset: Array.from(parent.childNodes).indexOf(node as ChildNode) };
}

export function lineElement(root: HTMLElement, line: number): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-line="${line}"]`);
}

function lineIndex(el: HTMLElement): number {
  return Number(el.dataset.line);
}

function linesIn(node: Node): HTMLElement[] {
  if (node.nodeType !== 1) return [];
  const el = node as HTMLElement;
  if (el.dataset.line !== undefined) return [el];
  return Array.from(el.querySelectorAll<HTMLElement>("[data-line]"));
}

function endOfLineEl(el: HTMLElement): Pos {
  return { line: lineIndex(el), offset: el.dataset.atom !== undefined ? 1 : domLength(el) };
}

/**
 * The line position of a DOM point inside the editor. A point between lines, such as the
 * end of a select-all, resolves to the end of the line before it when `end` is set and to
 * the start of the line after it otherwise.
 */
export function domPointToPos(
  root: HTMLElement,
  node: Node,
  offset: number,
  end = false,
): Pos | null {
  if (!root.contains(node)) return null;
  const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  const lineEl = el?.closest<HTMLElement>("[data-line]");
  if (lineEl && root.contains(lineEl)) {
    if (lineEl.dataset.atom !== undefined) {
      return { line: lineIndex(lineEl), offset: end ? 1 : 0 };
    }
    return { line: lineIndex(lineEl), offset: domPointToOffset(lineEl, node, offset) };
  }
  const children = Array.from(node.childNodes);
  if (end && offset > 0) {
    for (let i = Math.min(offset, children.length) - 1; i >= 0; i--) {
      const found = linesIn(children[i]!).at(-1);
      if (found) return endOfLineEl(found);
    }
  }
  for (let i = offset; i < children.length; i++) {
    const found = linesIn(children[i]!)[0];
    if (found) return { line: lineIndex(found), offset: 0 };
  }
  const lastLine = linesIn(node).at(-1);
  return lastLine ? endOfLineEl(lastLine) : null;
}

function posToDomPoint(root: HTMLElement, pos: Pos): { node: Node; offset: number } | null {
  const el = lineElement(root, pos.line);
  if (!el) return null;
  if (el.dataset.atom !== undefined) {
    const point = childPoint(el);
    return pos.offset === 0 ? point : { node: point.node, offset: point.offset + 1 };
  }
  return offsetToDomPoint(el, pos.offset);
}

/** The browser selection as line positions, or null when it is not inside the editor. */
export function readSelection(root: HTMLElement): Sel | null {
  const sel = root.ownerDocument.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !sel.focusNode) return null;
  if (!root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return null;
  const range = sel.getRangeAt(0);
  const anchorFirst =
    sel.isCollapsed ||
    (range.startContainer === sel.anchorNode && range.startOffset === sel.anchorOffset);
  const anchor = domPointToPos(
    root,
    sel.anchorNode,
    sel.anchorOffset,
    !sel.isCollapsed && !anchorFirst,
  );
  const focus = domPointToPos(
    root,
    sel.focusNode,
    sel.focusOffset,
    !sel.isCollapsed && anchorFirst,
  );
  return anchor && focus ? { anchor, focus } : null;
}

export function writeSelection(root: HTMLElement, sel: Sel): void {
  const selection = root.ownerDocument.getSelection();
  const anchor = posToDomPoint(root, sel.anchor);
  const focus = posToDomPoint(root, sel.focus);
  if (!selection || !anchor || !focus) return;
  try {
    selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
  } catch {
    // The line was removed between the edit and this call; the next render sets it again.
  }
}

/** The rectangle of the selection's focus end, for placing menus and scrolling to the caret. */
export function caretRect(root: HTMLElement, pos: Pos): DOMRect | null {
  const point = posToDomPoint(root, pos);
  const range = root.ownerDocument.createRange();
  if (!point || typeof range.getClientRects !== "function") return null;
  try {
    range.setStart(point.node, point.offset);
    range.collapse(true);
  } catch {
    return null;
  }
  const rect = range.getClientRects()[0];
  if (rect) return rect;
  // An empty line has no caret rectangle of its own, so use the line's box.
  return lineElement(root, pos.line)?.getBoundingClientRect() ?? null;
}

/** The box around a selection in the drawn text, for placing a menu beside it. */
export function selectionRect(root: HTMLElement, sel: Sel): DOMRect | null {
  const { from, to } = selRange(sel);
  const start = posToDomPoint(root, from);
  const end = posToDomPoint(root, to);
  const range = root.ownerDocument.createRange();
  if (start && end && typeof range.getBoundingClientRect === "function") {
    try {
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset);
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) return rect;
    } catch {
      // A line was removed since the selection was made; fall back to the caret.
    }
  }
  return caretRect(root, sel.focus);
}

/**
 * How wide a line is drawn, in percent of the page text's width. With `dragged`, how wide
 * it would be with that edge moved to `clientX`.
 */
export function lineWidth(
  root: HTMLElement,
  line: number,
  dragged?: { edge: "left" | "right"; clientX: number },
): number | null {
  const el = lineElement(root, line);
  const page = root.getBoundingClientRect().width;
  if (!el || !page) return null;
  const box = el.getBoundingClientRect();
  const width = !dragged
    ? box.width
    : dragged.edge === "right"
      ? dragged.clientX - box.left
      : box.right - dragged.clientX;
  return (width / page) * 100;
}

/** The line position under a pointer, falling back to the end of the nearest line. */
export function posFromPoint(
  root: HTMLElement,
  lines: readonly Line[],
  clientX: number,
  clientY: number,
): Pos | null {
  const doc = root.ownerDocument as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const range = doc.caretRangeFromPoint?.(clientX, clientY);
  const hit = range ? domPointToPos(root, range.startContainer, range.startOffset) : null;
  if (hit) return hit;

  let best: HTMLElement | null = null;
  let bestDistance = Infinity;
  for (const el of root.querySelectorAll<HTMLElement>("[data-line]")) {
    const box = el.getBoundingClientRect();
    const distance =
      clientY < box.top ? box.top - clientY : clientY > box.bottom ? clientY - box.bottom : 0;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = el;
    }
  }
  if (!best) return null;
  const line = lineIndex(best);
  const target = lines[line];
  return target ? { line, offset: isAtom(target) ? 1 : lineLength(target) } : null;
}
