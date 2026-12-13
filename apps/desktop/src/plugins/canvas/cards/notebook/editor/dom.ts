import { normalizeInlines, type Inline, type TextRun } from "../doc.ts";

/**
 * Deterministic DOM ↔ Inline[] codec and logical selection mapper for one editable block.
 * Atomic page-link chips (`[data-page-link]`) occupy 1 logical offset unit and stay
 * `contentEditable="false"` so Backspace/Delete removes them cleanly and clicks navigate.
 */

export function renderInlinesToDom(
  container: HTMLElement,
  inlines: readonly Inline[],
  resolvePageTitle: (pageId: string) => { title: string; missing: boolean },
): void {
  const doc = container.ownerDocument;
  const fragment = doc.createDocumentFragment();
  const normalized = normalizeInlines(inlines);

  for (const node of normalized) {
    if (node.type === "pageLink") {
      const { title, missing } = resolvePageTitle(node.pageId);
      const chip = doc.createElement("span");
      chip.className = "nb-link-chip nb-editor-chip";
      chip.contentEditable = "false";
      chip.dataset.pageLink = node.pageId;
      if (missing) chip.dataset.missing = "true";
      chip.textContent = title;
      fragment.appendChild(chip);
      continue;
    }

    let dom: Node = doc.createTextNode(node.text);
    if (node.code) {
      const el = doc.createElement("code");
      el.className = "nb-inline-code";
      el.appendChild(dom);
      dom = el;
    }
    if (node.italic) {
      const el = doc.createElement("em");
      el.appendChild(dom);
      dom = el;
    }
    if (node.bold) {
      const el = doc.createElement("strong");
      el.appendChild(dom);
      dom = el;
    }
    if (node.href) {
      const el = doc.createElement("a");
      el.className = "nb-ext-link";
      el.href = node.href;
      el.rel = "noopener noreferrer";
      el.appendChild(dom);
      dom = el;
    }
    fragment.appendChild(dom);
  }

  container.replaceChildren(fragment);
}

type MarkState = Omit<TextRun, "type" | "text">;

function readNodes(nodes: NodeListOf<ChildNode>, marks: MarkState, out: Inline[]): void {
  for (const node of Array.from(nodes)) {
    if (node.nodeType === 3) {
      const text = node.textContent ?? "";
      if (text) out.push({ type: "text", text, ...marks });
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as HTMLElement;
    const pageLink = el.dataset.pageLink;
    if (pageLink) {
      out.push({ type: "pageLink", pageId: pageLink });
      continue;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "br") continue;
    const next: MarkState = { ...marks };
    if (tag === "strong" || tag === "b") next.bold = true;
    if (tag === "em" || tag === "i") next.italic = true;
    if (tag === "code") next.code = true;
    if (tag === "a") {
      const href = el.getAttribute("href");
      if (href) next.href = href;
    }
    readNodes(el.childNodes, next, out);
  }
}

export function domToInlines(container: HTMLElement): Inline[] {
  const out: Inline[] = [];
  readNodes(container.childNodes, {}, out);
  return normalizeInlines(out);
}

function isPageLinkElement(node: Node): node is HTMLElement {
  return node.nodeType === 1 && Boolean((node as HTMLElement).dataset?.pageLink);
}

/** Counts logical length of a DOM node (1 for an atomic page-link chip, text length for text). */
function domNodeLogicalLength(node: Node): number {
  if (node.nodeType === 3) return (node.textContent ?? "").length;
  if (isPageLinkElement(node)) return 1;
  let total = 0;
  for (const child of Array.from(node.childNodes)) {
    total += domNodeLogicalLength(child);
  }
  return total;
}

/** Converts a DOM (node, offset) inside `container` to a logical offset within that block. */
export function domPointToOffset(
  container: HTMLElement,
  targetNode: Node,
  targetOffset: number,
): number {
  if (!container.contains(targetNode) && targetNode !== container) return 0;

  let offset = 0;
  let found = false;

  function walk(node: Node) {
    if (found) return;
    if (node === targetNode) {
      if (node.nodeType === 3) {
        offset += Math.min(targetOffset, (node.textContent ?? "").length);
      } else {
        const children = Array.from(node.childNodes);
        for (let i = 0; i < Math.min(targetOffset, children.length); i++) {
          offset += domNodeLogicalLength(children[i]!);
        }
      }
      found = true;
      return;
    }
    if (node.nodeType === 3) {
      offset += (node.textContent ?? "").length;
      return;
    }
    if (isPageLinkElement(node)) {
      if (node.contains(targetNode)) {
        found = true;
        return;
      }
      offset += 1;
      return;
    }
    for (const child of Array.from(node.childNodes)) {
      walk(child);
      if (found) return;
    }
  }

  walk(container);
  return offset;
}

/** Converts a logical offset inside `container` back to a DOM (node, offset) pair. */
export function offsetToDomPoint(
  container: HTMLElement,
  targetOffset: number,
): { node: Node; offset: number } {
  let remaining = Math.max(0, targetOffset);

  function walk(node: Node): { node: Node; offset: number } | null {
    if (node.nodeType === 3) {
      const len = (node.textContent ?? "").length;
      if (remaining <= len) return { node, offset: remaining };
      remaining -= len;
      return null;
    }
    if (isPageLinkElement(node)) {
      const parent = node.parentNode ?? container;
      const index = Array.from(parent.childNodes).indexOf(node as ChildNode);
      if (remaining === 0) return { node: parent, offset: index };
      if (remaining === 1) return { node: parent, offset: index + 1 };
      remaining -= 1;
      return null;
    }
    for (const child of Array.from(node.childNodes)) {
      const hit = walk(child);
      if (hit) return hit;
    }
    return null;
  }

  return walk(container) ?? { node: container, offset: container.childNodes.length };
}

/** Reads the current DOM selection if it lies inside `container`. */
export function readBlockSelection(container: HTMLElement): { start: number; end: number } | null {
  const sel = container.ownerDocument.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null;
  }
  const start = domPointToOffset(container, range.startContainer, range.startOffset);
  const end = domPointToOffset(container, range.endContainer, range.endOffset);
  return start <= end ? { start, end } : { start: end, end: start };
}

/** Restores logical selection [start, end] inside `container` and focuses it if needed. */
export function restoreBlockSelection(container: HTMLElement, start: number, end = start): void {
  const doc = container.ownerDocument;
  const sel = doc.getSelection();
  if (!sel) return;
  const a = offsetToDomPoint(container, start);
  const b = offsetToDomPoint(container, end);
  const range = doc.createRange();
  try {
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    // Ignore transient range mismatches during unmount.
  }
}

/** Computes a logical offset and screen rect from pointer coordinates for drag-from-sidebar linking. */
export function pointToBlockOffset(
  container: HTMLElement,
  clientX: number,
  clientY: number,
): { offset: number; rect: { x: number; y: number; height: number } } {
  const doc = container.ownerDocument as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  const fallbackRect = container.getBoundingClientRect();
  const fallback = {
    offset: domNodeLogicalLength(container),
    rect: {
      x: fallbackRect.left + 2,
      y: fallbackRect.top + 2,
      height: Math.max(18, Math.min(28, fallbackRect.height || 22)),
    },
  };

  let hitNode: Node | null = null;
  let hitOffset = 0;
  let caretRect: DOMRect | null = null;

  if (typeof doc.caretRangeFromPoint === "function") {
    const r = doc.caretRangeFromPoint(clientX, clientY);
    if (r && container.contains(r.startContainer)) {
      hitNode = r.startContainer;
      hitOffset = r.startOffset;
      caretRect = r.getBoundingClientRect();
    }
  } else if (typeof doc.caretPositionFromPoint === "function") {
    const p = doc.caretPositionFromPoint(clientX, clientY);
    if (p && container.contains(p.offsetNode)) {
      hitNode = p.offsetNode;
      hitOffset = p.offset;
      const r = doc.createRange();
      try {
        r.setStart(p.offsetNode, p.offset);
        r.collapse(true);
        caretRect = r.getBoundingClientRect();
      } catch {
        caretRect = null;
      }
    }
  }

  if (!hitNode) return fallback;
  const offset = domPointToOffset(container, hitNode, hitOffset);
  if (caretRect && (caretRect.height > 0 || caretRect.left > 0)) {
    return {
      offset,
      rect: {
        x: caretRect.left,
        y: caretRect.top,
        height: Math.max(18, caretRect.height || 22),
      },
    };
  }
  return { offset, rect: fallback.rect };
}
