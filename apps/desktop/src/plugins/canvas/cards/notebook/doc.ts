/**
 * Schema-driven document AST and canonical Markdown codec for Notebook pages.
 * Pure TypeScript (no DOM, React, or Electron), shared by the custom editor,
 * zoomable tree cards, spatial search, board picture, and Card Chat tools.
 */

export type TextRun = {
  type: "text";
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  href?: string;
};

export type PageLinkAtom = {
  type: "pageLink";
  pageId: string;
};

export type Inline = TextRun | PageLinkAtom;

export type ParagraphBlock = { type: "paragraph"; inlines: Inline[] };
export type HeadingBlock = { type: "heading"; level: 1 | 2 | 3; inlines: Inline[] };
export type BulletListBlock = { type: "bulletList"; items: Inline[][] };
export type OrderedListBlock = { type: "orderedList"; items: Inline[][] };
export type BlockquoteBlock = { type: "blockquote"; inlines: Inline[] };
export type CodeBlock = { type: "codeBlock"; lang: string; text: string };
export type DividerBlock = { type: "divider" };
export type ImageBlock = { type: "imageBlock"; imageId: string; caption: string };

export type Block =
  | ParagraphBlock
  | HeadingBlock
  | BulletListBlock
  | OrderedListBlock
  | BlockquoteBlock
  | CodeBlock
  | DividerBlock
  | ImageBlock;

export type Doc = { blocks: Block[] };

const SAFE_HREF = /^(?:https?:\/\/|mailto:)/i;
const IMAGE_BLOCK_RE = /^!\[((?:\\.|[^\]\\])*)\]\(canvas-image:([A-Za-z0-9_$-]{1,40})\)\s*$/;
const PAGE_LINK_PREFIX_RE = /^\[\[page:([A-Za-z0-9_$-]{1,40})\]\]/;

const PARSE_CACHE_LIMIT = 500;
const parseCache = new Map<string, Doc>();

export function isSafeHref(href: string): boolean {
  return SAFE_HREF.test(href.trim());
}

export function emptyDoc(): Doc {
  return { blocks: [{ type: "paragraph", inlines: [] }] };
}

function sameMarks(a: TextRun, b: TextRun): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.code) === Boolean(b.code) &&
    (a.href ?? "") === (b.href ?? "")
  );
}

/** Merges adjacent text runs with identical marks and removes empty runs. */
export function normalizeInlines(inlines: readonly Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const node of inlines) {
    if (node.type === "pageLink") {
      out.push({ type: "pageLink", pageId: node.pageId });
      continue;
    }
    if (!node.text) continue;
    const clean: TextRun = {
      type: "text",
      text: node.text,
      ...(node.bold ? { bold: true } : {}),
      ...(node.italic ? { italic: true } : {}),
      ...(node.code ? { code: true } : {}),
      ...(node.href && isSafeHref(node.href) ? { href: node.href } : {}),
    };
    const prev = out.at(-1);
    if (prev && prev.type === "text" && sameMarks(prev, clean)) {
      prev.text += clean.text;
    } else {
      out.push(clean);
    }
  }
  return out;
}

function unescapeCaption(raw: string): string {
  return raw.replace(/\\([\\\]])/g, "$1");
}

function escapeCaption(caption: string): string {
  return caption.replace(/([\\\]])/g, "\\$1");
}

function escapeMarkdownText(text: string): string {
  return text.replace(/([\\`*\[\]])/g, "\\$1");
}

function encodeHrefParens(href: string): string {
  return href.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** Finds the next unescaped occurrence of `token` in `source` at or after `from`. */
function findUnescaped(source: string, token: string, from: number): number {
  let i = from;
  while (i <= source.length - token.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source.startsWith(token, i)) return i;
    i++;
  }
  return -1;
}

/** Finds the closing `)` for a Markdown link URL, allowing balanced parentheses. */
function findClosingParen(source: string, from: number): number {
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      if (depth === 0) return i;
      depth--;
    } else if (/\s/.test(ch)) {
      return -1;
    }
  }
  return -1;
}

function parseInlineSegment(
  source: string,
  inherited: Omit<TextRun, "type" | "text"> = {},
): Inline[] {
  const out: Inline[] = [];
  let i = 0;
  let plain = "";

  const flushPlain = () => {
    if (plain) {
      out.push({ type: "text", text: plain, ...inherited });
      plain = "";
    }
  };

  while (i < source.length) {
    // Escaped character (including block-starter escapes like `\#`, `\-`, `\>`, `1\.`)
    if (source[i] === "\\" && i + 1 < source.length) {
      const next = source[i + 1]!;
      if ("\\`*[]()#->.+_".includes(next)) {
        plain += next;
        i += 2;
        continue;
      }
    }

    // Atomic page link: [[page:<id>]]
    if (source[i] === "[" && source[i + 1] === "[") {
      const match = PAGE_LINK_PREFIX_RE.exec(source.slice(i));
      if (match) {
        flushPlain();
        out.push({ type: "pageLink", pageId: match[1]! });
        i += match[0].length;
        continue;
      }
    }

    // Inline code: `...` (supports escaped backticks inside)
    if (source[i] === "`" && !inherited.code) {
      const end = findUnescaped(source, "`", i + 1);
      if (end > i + 1) {
        flushPlain();
        out.push({
          type: "text",
          text: source.slice(i + 1, end).replace(/\\`/g, "`"),
          ...inherited,
          code: true,
        });
        i = end + 1;
        continue;
      }
    }

    // External link: [label](url)
    if (source[i] === "[" && !inherited.href) {
      let closeBracket = -1;
      for (let j = i + 1; j < source.length; j++) {
        if (source[j] === "\\") {
          j++;
          continue;
        }
        if (source[j] === "]") {
          closeBracket = j;
          break;
        }
      }
      if (closeBracket > i + 1 && source[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(source, closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const href = source.slice(closeBracket + 2, closeParen).trim();
          if (isSafeHref(href)) {
            flushPlain();
            const label = source.slice(i + 1, closeBracket);
            out.push(...parseInlineSegment(label, { ...inherited, href }));
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bold + italic: ***...***
    if (source.startsWith("***", i) && !inherited.bold && !inherited.italic) {
      const end = findUnescaped(source, "***", i + 3);
      if (end > i + 3) {
        flushPlain();
        out.push(
          ...parseInlineSegment(source.slice(i + 3, end), {
            ...inherited,
            bold: true,
            italic: true,
          }),
        );
        i = end + 3;
        continue;
      }
    }

    // Bold: **...**
    if (source.startsWith("**", i) && !inherited.bold) {
      const end = findUnescaped(source, "**", i + 2);
      if (end > i + 2) {
        flushPlain();
        out.push(...parseInlineSegment(source.slice(i + 2, end), { ...inherited, bold: true }));
        i = end + 2;
        continue;
      }
    }

    // Italic: *...* or _..._ (underscore used cleanly next to bold runs)
    if (source[i] === "*" && source[i + 1] !== "*" && !inherited.italic) {
      let end = -1;
      for (let j = i + 1; j < source.length; j++) {
        if (source[j] === "\\") {
          j++;
          continue;
        }
        if (source[j] === "*") {
          // Allow `*a***b**` by closing at the first `*` before `**`!
          end = j;
          break;
        }
      }
      if (end > i + 1) {
        flushPlain();
        out.push(...parseInlineSegment(source.slice(i + 1, end), { ...inherited, italic: true }));
        i = end + 1;
        continue;
      }
    }

    plain += source[i]!;
    i++;
  }

  flushPlain();
  return normalizeInlines(out);
}

export function parseInlines(source: string): Inline[] {
  return parseInlineSegment(source);
}

export function serializeInlines(inlines: readonly Inline[]): string {
  const parts: string[] = [];
  for (const node of normalizeInlines(inlines)) {
    if (node.type === "pageLink") {
      parts.push(`[[page:${node.pageId}]]`);
      continue;
    }
    let chunk: string;
    if (node.code) {
      chunk = `\`${node.text.replace(/`/g, "\\`")}\``;
    } else {
      chunk = escapeMarkdownText(node.text);
    }
    if (node.bold && node.italic) chunk = `***${chunk}***`;
    else if (node.bold) chunk = `**${chunk}**`;
    else if (node.italic) chunk = `*${chunk}*`;
    if (node.href && isSafeHref(node.href)) chunk = `[${chunk}](${encodeHrefParens(node.href)})`;
    parts.push(chunk);
  }
  return parts.join("");
}

/** Escapes leading block-starter tokens in a plain paragraph so it round-trips as a paragraph. */
function escapeLeadingBlockSyntax(serialized: string): string {
  if (/^(?:#{1,6}(?:\s|$)|[-*+](?:\s|$)|>(?:\s|$)|`{3,}|(?:---|\*\*\*|___)\s*$)/.test(serialized)) {
    return `\\${serialized}`;
  }
  if (/^\d+\.(?:\s|$)/.test(serialized)) {
    return serialized.replace(/^(\d+)\./, "$1\\.");
  }
  return serialized;
}

function cloneDoc(doc: Doc): Doc {
  return {
    blocks: doc.blocks.map((block) => {
      switch (block.type) {
        case "paragraph":
        case "blockquote":
          return { ...block, inlines: block.inlines.map((n) => ({ ...n })) };
        case "heading":
          return { ...block, inlines: block.inlines.map((n) => ({ ...n })) };
        case "bulletList":
        case "orderedList":
          return { ...block, items: block.items.map((item) => item.map((n) => ({ ...n }))) };
        case "codeBlock":
        case "divider":
        case "imageBlock":
          return { ...block };
      }
    }),
  };
}

/** Parses canonical notebook Markdown into a structured Doc AST (with bounded caching). */
export function parseMarkdown(markdown: string): Doc {
  const cached = parseCache.get(markdown);
  if (cached) return cloneDoc(cached);

  const text = markdown.replace(/\r\n?/g, "\n");
  if (!text.trim()) return emptyDoc();
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (supports 3+ backticks so code containing ``` round-trips)
    const fence = /^(`{3,})([A-Za-z0-9_+-]*)\s*$/.exec(line);
    if (fence) {
      const fenceLen = fence[1]!.length;
      const lang = fence[2] ?? "";
      const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "codeBlock", lang, text: codeLines.join("\n") });
      continue;
    }

    // Divider
    if (/^(?:---|\*\*\*|___)\s*$/.test(line.trim())) {
      blocks.push({ type: "divider" });
      i++;
      continue;
    }

    // Standalone image block
    const img = IMAGE_BLOCK_RE.exec(line.trim());
    if (img) {
      blocks.push({
        type: "imageBlock",
        caption: unescapeCaption(img[1] ?? ""),
        imageId: img[2]!,
      });
      i++;
      continue;
    }

    // Heading (H1-H3; deeper headings clamp to H3; allows empty heading)
    const heading = /^(#{1,6})(?:\s+(.*)|\s*)$/.exec(line);
    if (heading) {
      const level = Math.min(3, heading[1]!.length) as 1 | 2 | 3;
      blocks.push({ type: "heading", level, inlines: parseInlines(heading[2] ?? "") });
      i++;
      continue;
    }

    // Blockquote
    if (/^>(?:\s|$)/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>(?:\s|$)/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "blockquote", inlines: parseInlines(quoteLines.join(" ").trim()) });
      continue;
    }

    // Bullet list
    if (/^[-*+](?:\s+|$)/.test(line)) {
      const items: Inline[][] = [];
      while (i < lines.length && /^[-*+](?:\s+|$)/.test(lines[i]!)) {
        items.push(parseInlines(lines[i]!.replace(/^[-*+]\s?/, "")));
        i++;
      }
      blocks.push({ type: "bulletList", items });
      continue;
    }

    // Ordered list
    if (/^\d+\.(?:\s+|$)/.test(line)) {
      const items: Inline[][] = [];
      while (i < lines.length && /^\d+\.(?:\s+|$)/.test(lines[i]!)) {
        items.push(parseInlines(lines[i]!.replace(/^\d+\.\s?/, "")));
        i++;
      }
      blocks.push({ type: "orderedList", items });
      continue;
    }

    // Paragraph (coalesces consecutive plain lines until blank line or block starter)
    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^`{3,}/.test(lines[i]!) &&
      !/^(?:---|\*\*\*|___)\s*$/.test(lines[i]!.trim()) &&
      !IMAGE_BLOCK_RE.test(lines[i]!.trim()) &&
      !/^#{1,6}(?:\s|$)/.test(lines[i]!) &&
      !/^>(?:\s|$)/.test(lines[i]!) &&
      !/^[-*+](?:\s|$)/.test(lines[i]!) &&
      !/^\d+\.(?:\s|$)/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    blocks.push({ type: "paragraph", inlines: parseInlines(paraLines.join(" ")) });
  }

  const result = blocks.length ? { blocks } : emptyDoc();
  if (parseCache.size >= PARSE_CACHE_LIMIT) {
    const firstKey = parseCache.keys().next().value;
    if (firstKey !== undefined) parseCache.delete(firstKey);
  }
  parseCache.set(markdown, result);
  return cloneDoc(result);
}

/** Serializes a Doc AST back to canonical notebook Markdown without mutating code blocks. */
export function serializeMarkdown(doc: Doc): string {
  const chunks: string[] = [];
  for (const block of doc.blocks) {
    switch (block.type) {
      case "paragraph": {
        const text = escapeLeadingBlockSyntax(serializeInlines(block.inlines));
        if (text) chunks.push(text);
        break;
      }
      case "heading": {
        const body = serializeInlines(block.inlines);
        chunks.push(body ? `${"#".repeat(block.level)} ${body}` : "#".repeat(block.level));
        break;
      }
      case "bulletList": {
        const lines = block.items.map((item) => {
          const text = serializeInlines(item);
          return text ? `- ${text}` : "-";
        });
        if (lines.length) chunks.push(lines.join("\n"));
        break;
      }
      case "orderedList": {
        const lines = block.items.map((item, idx) => {
          const text = serializeInlines(item);
          return text ? `${idx + 1}. ${text}` : `${idx + 1}.`;
        });
        if (lines.length) chunks.push(lines.join("\n"));
        break;
      }
      case "blockquote": {
        const text = serializeInlines(block.inlines);
        chunks.push(text ? `> ${text}` : ">");
        break;
      }
      case "codeBlock": {
        let maxRun = 2;
        for (const m of block.text.matchAll(/`+/g)) {
          if (m[0].length > maxRun) maxRun = m[0].length;
        }
        const fence = "`".repeat(maxRun + 1);
        chunks.push(`${fence}${block.lang}\n${block.text}\n${fence}`);
        break;
      }
      case "divider": {
        chunks.push("---");
        break;
      }
      case "imageBlock": {
        chunks.push(`![${escapeCaption(block.caption)}](canvas-image:${block.imageId})`);
        break;
      }
    }
  }
  return chunks.join("\n\n");
}

export function inlinePlainText(
  inlines: readonly Inline[],
  resolvePageTitle?: (pageId: string) => string,
): string {
  let out = "";
  for (const node of inlines) {
    if (node.type === "text") out += node.text;
    else out += resolvePageTitle ? resolvePageTitle(node.pageId) : "Linked page";
  }
  return out;
}

export function extractHeadings(
  doc: Doc,
  resolvePageTitle?: (pageId: string) => string,
): { level: 1 | 2 | 3; text: string }[] {
  const out: { level: 1 | 2 | 3; text: string }[] = [];
  for (const block of doc.blocks) {
    if (block.type === "heading") {
      const text = inlinePlainText(block.inlines, resolvePageTitle).trim();
      if (text) out.push({ level: block.level, text });
    }
  }
  return out;
}

export function extractImageIds(doc: Doc): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const block of doc.blocks) {
    if (block.type === "imageBlock" && !seen.has(block.imageId)) {
      seen.add(block.imageId);
      out.push(block.imageId);
    }
  }
  return out;
}

export function extractImageCaptions(doc: Doc): string[] {
  const out: string[] = [];
  for (const block of doc.blocks) {
    if (block.type === "imageBlock" && block.caption.trim()) out.push(block.caption.trim());
  }
  return out;
}

export function extractPageLinks(doc: Doc): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const scan = (inlines: readonly Inline[]) => {
    for (const node of inlines) {
      if (node.type === "pageLink" && !seen.has(node.pageId)) {
        seen.add(node.pageId);
        out.push(node.pageId);
      }
    }
  };
  for (const block of doc.blocks) {
    if (block.type === "paragraph" || block.type === "heading" || block.type === "blockquote") {
      scan(block.inlines);
    } else if (block.type === "bulletList" || block.type === "orderedList") {
      for (const item of block.items) scan(item);
    }
  }
  return out;
}

export function extractPlainText(doc: Doc, resolvePageTitle?: (pageId: string) => string): string {
  const parts: string[] = [];
  for (const block of doc.blocks) {
    switch (block.type) {
      case "paragraph":
      case "heading":
      case "blockquote": {
        const line = inlinePlainText(block.inlines, resolvePageTitle).trim();
        if (line) parts.push(line);
        break;
      }
      case "bulletList":
      case "orderedList": {
        for (const item of block.items) {
          const line = inlinePlainText(item, resolvePageTitle).trim();
          if (line) parts.push(line);
        }
        break;
      }
      case "codeBlock": {
        if (block.text.trim()) parts.push(block.text.trim());
        break;
      }
      case "imageBlock": {
        if (block.caption.trim()) parts.push(block.caption.trim());
        break;
      }
      case "divider":
        break;
    }
  }
  return parts.join("\n");
}

export function wordCount(doc: Doc, resolvePageTitle?: (pageId: string) => string): number {
  const text = extractPlainText(doc, resolvePageTitle).trim();
  if (!text) return 0;
  return text.split(/\s+/).length;
}
