import { CANVAS_IMAGE_MIMES, type CanvasImageMime } from "../../../contract.ts";
import {
  isSafeHref,
  normalizeInlines,
  parseMarkdown,
  type Block,
  type Inline,
  type TextRun,
} from "../doc.ts";
import { isRich, type Line } from "./lines.ts";

const ALLOWED_IMAGE_MIME_SET = new Set<string>(CANVAS_IMAGE_MIMES);
const RECORD_ID = /^[A-Za-z0-9_$-]{1,40}$/;

export function isAllowedCanvasImageMime(mime: string): mime is CanvasImageMime {
  return ALLOWED_IMAGE_MIME_SET.has(mime);
}

/** The supported image files on a clipboard. */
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

const SKIPPED = new Set([
  "script",
  "style",
  "noscript",
  "head",
  "meta",
  "link",
  "title",
  "template",
  "iframe",
  "object",
  "svg",
  "button",
  "input",
  "textarea",
  "select",
]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const BLOCK_TAGS =
  "p,div,h1,h2,h3,h4,h5,h6,ul,ol,li,pre,blockquote,hr,table,section,article,figure";
const BREAKING = new Set(["p", "div", "li", "br", "tr"]);

/** HTML source whitespace collapses to one space; a non-breaking space is a space that stays. */
function htmlText(node: Node): string {
  return (node.textContent ?? "").replace(/[ \t\r\n\f]+/g, " ").replace(/ /g, " ");
}

/**
 * The marks an element adds. Inline styles count too: Google Docs wraps a whole copy in
 * `<b style="font-weight:normal">` and marks real bold with `font-weight:700` on a span.
 */
function marksOf(el: HTMLElement, marks: MarkState): MarkState {
  const tag = el.tagName.toLowerCase();
  const next: MarkState = { ...marks };
  if (tag === "strong" || tag === "b") next.bold = true;
  if (tag === "em" || tag === "i") next.italic = true;
  if (tag === "code" || tag === "kbd" || tag === "samp" || tag === "tt") next.code = true;
  const weight = el.style?.fontWeight;
  if (weight) {
    if (weight === "bold" || weight === "bolder" || Number(weight) >= 600) next.bold = true;
    else delete next.bold;
  }
  const slant = el.style?.fontStyle;
  if (slant === "italic" || slant === "oblique") next.italic = true;
  else if (slant === "normal") delete next.italic;
  if (tag === "a") {
    const href = el.getAttribute("href")?.trim();
    if (href && isSafeHref(href)) next.href = href;
  }
  return next;
}

function endsWithSpace(out: Inline[]): boolean {
  const last = out.at(-1);
  return !last || (last.type === "text" && /\s$/.test(last.text));
}

function walkInlineNodes(nodes: NodeListOf<ChildNode>, marks: MarkState, out: Inline[]) {
  for (const node of Array.from(nodes)) {
    if (node.nodeType === 3) {
      const value = htmlText(node);
      if (value) out.push({ type: "text", text: value, ...marks });
      continue;
    }
    if (node.nodeType !== 1) continue;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    if (SKIPPED.has(tag) || tag === "ul" || tag === "ol") continue;
    const pageLinkId = el.getAttribute("data-page-link");
    if (pageLinkId && RECORD_ID.test(pageLinkId)) {
      out.push({ type: "pageLink", pageId: pageLinkId });
      continue;
    }
    // Two paragraphs inside one quote or list item stay separate words.
    if (BREAKING.has(tag) && !endsWithSpace(out)) out.push({ type: "text", text: " ", ...marks });
    walkInlineNodes(el.childNodes, marksOf(el, marks), out);
  }
}

function trimInlines(inlines: Inline[]): Inline[] {
  const out = normalizeInlines(inlines);
  const first = out[0];
  if (first?.type === "text") first.text = first.text.replace(/^\s+/, "");
  const last = out.at(-1);
  if (last?.type === "text") last.text = last.text.replace(/\s+$/, "");
  return normalizeInlines(out);
}

function collectInlines(el: HTMLElement): Inline[] {
  const out: Inline[] = [];
  walkInlineNodes(el.childNodes, {}, out);
  return trimInlines(out);
}

/** List items in order. A nested list's items follow their parent item at the same level. */
function collectListItems(list: HTMLElement, items: Inline[][]) {
  for (const child of Array.from(list.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === "ul" || tag === "ol") {
      collectListItems(child as HTMLElement, items);
    } else if (tag === "li") {
      items.push(collectInlines(child as HTMLElement));
      for (const nested of Array.from(child.children)) {
        const nestedTag = nested.tagName.toLowerCase();
        if (nestedTag === "ul" || nestedTag === "ol")
          collectListItems(nested as HTMLElement, items);
      }
    }
  }
}

/**
 * Turns pasted HTML into notebook blocks. Only structure, bold, italic, code, safe links,
 * page links and this notebook's own images survive; fonts, colours and scripts do not.
 */
export function sanitizeHtmlToBlocks(html: string): Block[] {
  if (typeof DOMParser === "undefined") {
    return parseMarkdown(html.replace(/<[^>]+>/g, " ")).blocks;
  }
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const blocks: Block[] = [];

  const flush = (buffer: Inline[]) => {
    const clean = trimInlines(buffer);
    if (clean.length) blocks.push({ type: "paragraph", inlines: clean });
    buffer.length = 0;
  };

  function walkBlockChildren(parent: HTMLElement, marks: MarkState) {
    const buffer: Inline[] = [];
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === 3) {
        const text = htmlText(child);
        if (text) buffer.push({ type: "text", text, ...marks });
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as HTMLElement;
      const tag = el.tagName.toLowerCase();
      const pageLinkId = el.getAttribute("data-page-link");
      if (pageLinkId && RECORD_ID.test(pageLinkId)) {
        buffer.push({ type: "pageLink", pageId: pageLinkId });
        continue;
      }
      const imageId = el.getAttribute("data-nb-image");
      if (imageId && RECORD_ID.test(imageId)) {
        flush(buffer);
        blocks.push({
          type: "imageBlock",
          imageId,
          caption: el.getAttribute("data-caption") ?? "",
        });
        continue;
      }
      if (SKIPPED.has(tag)) continue;
      if (tag === "br") {
        flush(buffer);
        continue;
      }
      if (HEADINGS.has(tag)) {
        flush(buffer);
        const inlines = collectInlines(el);
        const level = Math.min(3, Number(tag[1])) as 1 | 2 | 3;
        if (inlines.length) blocks.push({ type: "heading", level, inlines });
        continue;
      }
      if (tag === "p" || tag === "blockquote") {
        flush(buffer);
        const inlines = collectInlines(el);
        if (inlines.length) {
          blocks.push({ type: tag === "p" ? "paragraph" : "blockquote", inlines });
        }
        continue;
      }
      if (tag === "pre") {
        flush(buffer);
        for (const br of Array.from(el.querySelectorAll("br"))) br.replaceWith("\n");
        const text = (el.textContent ?? "").replace(/\r\n?/g, "\n").replace(/\n$/, "");
        blocks.push({ type: "codeBlock", lang: "", text });
        continue;
      }
      if (tag === "hr") {
        flush(buffer);
        blocks.push({ type: "divider" });
        continue;
      }
      if (tag === "ul" || tag === "ol") {
        flush(buffer);
        const items: Inline[][] = [];
        collectListItems(el, items);
        if (items.length) {
          blocks.push({ type: tag === "ul" ? "bulletList" : "orderedList", items });
        }
        continue;
      }
      // A selection inside one list is copied as bare items without their list.
      if (tag === "li") {
        flush(buffer);
        const last = blocks.at(-1);
        const item = collectInlines(el);
        if (last?.type === "bulletList") last.items.push(item);
        else blocks.push({ type: "bulletList", items: [item] });
        continue;
      }
      // Anything else that holds blocks is only a wrapper around them.
      if (el.querySelector(BLOCK_TAGS)) {
        flush(buffer);
        walkBlockChildren(el, marksOf(el, marks));
        continue;
      }
      if (tag === "div" || tag === "td" || tag === "th" || tag === "section") flush(buffer);
      walkInlineNodes(el.childNodes, marksOf(el, marks), buffer);
      if (tag === "div" || tag === "td" || tag === "th" || tag === "section") flush(buffer);
    }
    flush(buffer);
  }

  walkBlockChildren(parsed.body, {});
  return blocks;
}

/** Pasted plain text becomes one paragraph per line, with no Markdown parsing. */
export function sanitizePlainTextToBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.trim()) blocks.push({ type: "paragraph", inlines: [{ type: "text", text: line }] });
  }
  return blocks;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttribute(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

/** HTML drops leading, trailing and repeated spaces, so those go out as non-breaking spaces. */
function escapeText(text: string): string {
  return escapeHtml(text)
    .replace(/^ | $/g, " ")
    .replace(/ {2,}/g, (run) => ` ${" ".repeat(run.length - 1)}`);
}

function inlinesToHtml(inlines: readonly Inline[], pageTitle: (pageId: string) => string): string {
  let html = "";
  for (const node of inlines) {
    if (node.type === "pageLink") {
      html += `<span data-page-link="${escapeAttribute(node.pageId)}">${escapeHtml(pageTitle(node.pageId))}</span>`;
      continue;
    }
    let chunk = escapeText(node.text);
    if (node.code) chunk = `<code>${chunk}</code>`;
    if (node.italic) chunk = `<em>${chunk}</em>`;
    if (node.bold) chunk = `<strong>${chunk}</strong>`;
    if (node.href) chunk = `<a href="${escapeAttribute(node.href)}">${chunk}</a>`;
    html += chunk;
  }
  return html;
}

/**
 * The HTML that copy and cut put on the clipboard. Text from inside one line is copied
 * without a block around it, so it pastes into the middle of another line.
 */
export function linesToHtml(lines: readonly Line[], pageTitle: (pageId: string) => string): string {
  const only = lines[0];
  if (lines.length === 1 && isRich(only)) return inlinesToHtml(only.inlines, pageTitle);
  let html = "";
  let openList: "ul" | "ol" | null = null;
  const closeList = () => {
    if (openList) html += `</${openList}>`;
    openList = null;
  };
  for (const line of lines) {
    if (line.kind === "bullet" || line.kind === "ordered") {
      const list = line.kind === "bullet" ? "ul" : "ol";
      if (openList !== list) {
        closeList();
        html += `<${list}>`;
        openList = list;
      }
      html += `<li>${inlinesToHtml(line.inlines, pageTitle)}</li>`;
      continue;
    }
    closeList();
    switch (line.kind) {
      case "paragraph":
        html += `<p>${inlinesToHtml(line.inlines, pageTitle)}</p>`;
        break;
      case "h1":
      case "h2":
      case "h3":
        html += `<${line.kind}>${inlinesToHtml(line.inlines, pageTitle)}</${line.kind}>`;
        break;
      case "quote":
        html += `<blockquote>${inlinesToHtml(line.inlines, pageTitle)}</blockquote>`;
        break;
      case "code":
        html += `<pre><code>${escapeHtml(line.text)}</code></pre>`;
        break;
      case "divider":
        html += "<hr>";
        break;
      case "image":
        html += `<figure data-nb-image="${escapeAttribute(line.imageId)}" data-caption="${escapeAttribute(line.caption)}">${escapeHtml(line.caption)}</figure>`;
        break;
    }
  }
  closeList();
  return html;
}

/** The plain text that copy and cut put on the clipboard, one line of text per line. */
export function linesToPlainText(
  lines: readonly Line[],
  pageTitle: (pageId: string) => string,
): string {
  return lines
    .map((line) => {
      if (isRich(line)) {
        return line.inlines
          .map((node) => (node.type === "text" ? node.text : pageTitle(node.pageId)))
          .join("");
      }
      if (line.kind === "code") return line.text;
      return line.kind === "image" ? line.caption : "---";
    })
    .join("\n");
}
