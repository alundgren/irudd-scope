import { CANVAS_IMAGE_MIMES, type CanvasImageMime } from "../../../contract.ts";
import {
  isSafeHref,
  normalizeInlines,
  parseMarkdown,
  type Block,
  type Inline,
  type TextRun,
} from "../doc.ts";

const ALLOWED_IMAGE_MIME_SET = new Set<string>(CANVAS_IMAGE_MIMES);

export function isAllowedCanvasImageMime(mime: string): mime is CanvasImageMime {
  return ALLOWED_IMAGE_MIME_SET.has(mime);
}

/** Extracts supported clipboard image files from a ClipboardEvent's DataTransfer. */
export function extractClipboardImages(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer) return [];
  const files: File[] = [];
  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === "file" && isAllowedCanvasImageMime(item.type)) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (!files.length && dataTransfer.files) {
    for (const file of Array.from(dataTransfer.files)) {
      if (isAllowedCanvasImageMime(file.type)) files.push(file);
    }
  }
  return files;
}

type MarkState = Omit<TextRun, "type" | "text">;

function walkInlineNodes(nodes: NodeListOf<ChildNode>, marks: MarkState, out: Inline[]) {
  for (const node of Array.from(nodes)) {
    if (node.nodeType === 3) {
      const value = (node.textContent ?? "").replace(/\r?\n/g, " ");
      if (value) out.push({ type: "text", text: value, ...marks });
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (
      tag === "script" ||
      tag === "style" ||
      tag === "noscript" ||
      tag === "meta" ||
      tag === "link"
    ) {
      continue;
    }
    if (tag === "br") {
      out.push({ type: "text", text: " ", ...marks });
      continue;
    }
    const pageLinkId = el.getAttribute("data-page-link");
    if (pageLinkId && /^[A-Za-z0-9_$-]{1,40}$/.test(pageLinkId)) {
      out.push({ type: "pageLink", pageId: pageLinkId });
      continue;
    }
    const nextMarks: MarkState = { ...marks };
    if (tag === "strong" || tag === "b") nextMarks.bold = true;
    if (tag === "em" || tag === "i") nextMarks.italic = true;
    if (tag === "code" || tag === "kbd") nextMarks.code = true;
    if (tag === "a") {
      const href = el.getAttribute("href")?.trim();
      if (href && isSafeHref(href)) nextMarks.href = href;
    }
    walkInlineNodes(el.childNodes, nextMarks, out);
  }
}

function collectInlines(el: HTMLElement): Inline[] {
  const out: Inline[] = [];
  walkInlineNodes(el.childNodes, {}, out);
  return normalizeInlines(out);
}

/**
 * Sanitizes pasted rich HTML into clean notebook Blocks, stripping all foreign fonts,
 * colours, inline styles, classes, scripts, and unsafe URLs.
 */
export function sanitizeHtmlToBlocks(html: string): Block[] {
  if (typeof DOMParser === "undefined") {
    return parseMarkdown(html.replace(/<[^>]+>/g, " ")).blocks;
  }
  const parser = new DOMParser();
  const parsed = parser.parseFromString(html, "text/html");
  const blocks: Block[] = [];

  const pushInlineBuffer = (buffer: Inline[]) => {
    const clean = normalizeInlines(buffer);
    if (clean.length) blocks.push({ type: "paragraph", inlines: clean });
    buffer.length = 0;
  };

  function walkBlockChildren(parent: HTMLElement) {
    const inlineBuffer: Inline[] = [];
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === 3) {
        const text = (child.textContent ?? "").replace(/\r?\n/g, " ");
        if (text && (text.trim() || inlineBuffer.length > 0)) {
          inlineBuffer.push({ type: "text", text });
        }
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as HTMLElement;
      const pageLinkId = el.getAttribute("data-page-link");
      if (pageLinkId && /^[A-Za-z0-9_$-]{1,40}$/.test(pageLinkId)) {
        inlineBuffer.push({ type: "pageLink", pageId: pageLinkId });
        continue;
      }
      const tag = el.tagName.toLowerCase();
      if (
        tag === "script" ||
        tag === "style" ||
        tag === "noscript" ||
        tag === "head" ||
        tag === "meta"
      ) {
        continue;
      }
      if (
        tag === "h1" ||
        tag === "h2" ||
        tag === "h3" ||
        tag === "h4" ||
        tag === "h5" ||
        tag === "h6"
      ) {
        pushInlineBuffer(inlineBuffer);
        const level = Math.min(3, Number(tag[1])) as 1 | 2 | 3;
        const inlines = collectInlines(el);
        if (inlines.length) blocks.push({ type: "heading", level, inlines });
        continue;
      }
      if (tag === "p") {
        pushInlineBuffer(inlineBuffer);
        const inlines = collectInlines(el);
        if (inlines.length) blocks.push({ type: "paragraph", inlines });
        continue;
      }
      if (tag === "blockquote") {
        pushInlineBuffer(inlineBuffer);
        const inlines = collectInlines(el);
        if (inlines.length) blocks.push({ type: "blockquote", inlines });
        continue;
      }
      if (tag === "pre") {
        pushInlineBuffer(inlineBuffer);
        const text = (el.textContent ?? "").replace(/\r\n?/g, "\n").replace(/\n$/, "");
        blocks.push({ type: "codeBlock", lang: "", text });
        continue;
      }
      if (tag === "hr") {
        pushInlineBuffer(inlineBuffer);
        blocks.push({ type: "divider" });
        continue;
      }
      if (tag === "ul" || tag === "ol") {
        pushInlineBuffer(inlineBuffer);
        const items: Inline[][] = [];
        for (const li of Array.from(el.children)) {
          if (li.tagName.toLowerCase() === "li") {
            items.push(collectInlines(li as HTMLElement));
          }
        }
        if (items.length) {
          blocks.push({
            type: tag === "ul" ? "bulletList" : "orderedList",
            items,
          });
        }
        continue;
      }
      if (
        tag === "div" ||
        tag === "section" ||
        tag === "article" ||
        tag === "main" ||
        tag === "header"
      ) {
        pushInlineBuffer(inlineBuffer);
        walkBlockChildren(el);
        continue;
      }
      // Inline element at top level
      walkInlineNodes(
        el.childNodes,
        tag === "strong" || tag === "b"
          ? { bold: true }
          : tag === "em" || tag === "i"
            ? { italic: true }
            : tag === "code"
              ? { code: true }
              : tag === "a" && el.getAttribute("href") && isSafeHref(el.getAttribute("href")!)
                ? { href: el.getAttribute("href")!.trim() }
                : {},
        inlineBuffer,
      );
    }
    pushInlineBuffer(inlineBuffer);
  }

  walkBlockChildren(parsed.body);
  return blocks;
}

/** Converts pasted plain text into literal paragraph Blocks without Markdown re-parsing. */
export function sanitizePlainTextToBlocks(text: string): Block[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];
  const paragraphs = normalized.split(/\n{2,}/);
  const blocks: Block[] = [];
  for (const raw of paragraphs) {
    const lines = raw.split("\n").filter((line) => line.length > 0);
    for (const line of lines) {
      blocks.push({ type: "paragraph", inlines: [{ type: "text", text: line }] });
    }
  }
  return blocks;
}
