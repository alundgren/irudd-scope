import type {
  Block,
  Inline,
  TextRun,
} from "../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import { normalizeInlines } from "../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import type { Line } from "../apps/desktop/src/plugins/canvas/cards/notebook/editor/lines.ts";
import { keysBetween } from "../apps/desktop/src/plugins/canvas/order.ts";

/**
 * A short way to write a Notebook page in a test. Scope does not read or store this; pages
 * are block records. One line of text is one block:
 *
 *   # h1, ## h2, ### h3, > quote, - bullet, 1. ordered, --- divider,
 *   ![caption](canvas-image:ID) image, and ``` ... ``` around a code block.
 *
 * Inside a line: **bold**, *italic*, `code`, [text](url) and [[page:ID]].
 */

const TOKEN =
  /\[\[page:([a-z0-9$]+)\]\]|\[([^\]]+)\]\(([^)\s]+)\)|\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|\*(.+?)\*|`([^`]+)`/g;

function inlines(source: string, marks: Omit<TextRun, "type" | "text"> = {}): Inline[] {
  const out: Inline[] = [];
  const plain = (text: string) => {
    if (text) out.push({ type: "text", text, ...marks });
  };
  let last = 0;
  for (const match of source.matchAll(TOKEN)) {
    plain(source.slice(last, match.index));
    last = match.index + match[0].length;
    const [, pageId, label, href, both, bold, italic, code] = match;
    if (pageId) out.push({ type: "pageLink", pageId });
    else if (label) out.push(...inlines(label, { ...marks, href }));
    else if (both) out.push(...inlines(both, { ...marks, bold: true, italic: true }));
    else if (bold) out.push(...inlines(bold, { ...marks, bold: true }));
    else if (italic) out.push(...inlines(italic, { ...marks, italic: true }));
    else if (code) out.push({ type: "text", text: code, ...marks, code: true });
  }
  plain(source.slice(last));
  return normalizeInlines(out);
}

/** The lines the text stands for, without IDs. */
export function lines(text: string): Line[] {
  const out: Line[] = [];
  const rows = text.split("\n");
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const fence = /^```([A-Za-z0-9_+-]*)$/.exec(row);
    if (fence) {
      const code: string[] = [];
      for (i++; i < rows.length && rows[i] !== "```"; i++) code.push(rows[i]!);
      out.push({ kind: "code", lang: fence[1]!, text: code.join("\n") });
      continue;
    }
    if (!row.trim()) continue;
    const image = /^!\[(.*)\]\(canvas-image:([a-z0-9$]+)\)$/.exec(row);
    const heading = /^(#{1,3}) (.*)$/.exec(row);
    if (row === "---") out.push({ kind: "divider" });
    else if (image) out.push({ kind: "image", imageId: image[2]!, caption: image[1]! });
    else if (heading)
      out.push({ kind: `h${heading[1]!.length as 1 | 2 | 3}`, inlines: inlines(heading[2]!) });
    else if (row.startsWith("> ")) out.push({ kind: "quote", inlines: inlines(row.slice(2)) });
    else if (row.startsWith("- ")) out.push({ kind: "bullet", inlines: inlines(row.slice(2)) });
    else if (/^\d+\. /.test(row))
      out.push({ kind: "ordered", inlines: inlines(row.replace(/^\d+\. /, "")) });
    else out.push({ kind: "paragraph", inlines: inlines(row) });
  }
  return out;
}

function showInlines(nodes: readonly Inline[]): string {
  return nodes
    .map((node) => {
      if (node.type === "pageLink") return `[[page:${node.pageId}]]`;
      let text = node.code ? `\`${node.text}\`` : node.text;
      if (node.bold && node.italic) text = `***${text}***`;
      else if (node.bold) text = `**${text}**`;
      else if (node.italic) text = `*${text}*`;
      return node.href ? `[${text}](${node.href})` : text;
    })
    .join("");
}

const PREFIX = { h1: "#", h2: "##", h3: "###", quote: ">", bullet: "-" } as const;

/**
 * The lines as text. List items that follow each other are one line apart and everything
 * else two. An empty paragraph is left out.
 */
export function show(value: readonly Line[] | { lines: readonly Line[] }): string {
  const all = "lines" in value ? value.lines : value;
  let out = "";
  let previous: Line["kind"] | undefined;
  let number = 0;
  for (const line of all) {
    number = line.kind === "ordered" && previous === "ordered" ? number + 1 : 1;
    let text: string;
    if (line.kind === "divider") text = "---";
    else if (line.kind === "image") text = `![${line.caption}](canvas-image:${line.imageId})`;
    else if (line.kind === "code") text = `\`\`\`${line.lang}\n${line.text}\n\`\`\``;
    else {
      const body = showInlines(line.inlines);
      if (line.kind === "paragraph") {
        if (!body) continue;
        text = body;
      } else {
        const prefix = line.kind === "ordered" ? `${number}.` : PREFIX[line.kind];
        text = body ? `${prefix} ${body}` : prefix;
      }
    }
    const inList = (line.kind === "bullet" || line.kind === "ordered") && previous === line.kind;
    out += (out ? (inList ? "\n" : "\n\n") : "") + text;
    previous = line.kind;
  }
  return out;
}

function blockId(tag: string, index: number): string {
  return `${tag}${String(index).padStart(8 - tag.length, "0")}`;
}

/** The blocks the text stands for, with IDs that start with `tag`. */
export function blocks(text: string, tag = "blk"): Block[] {
  return lines(text).map((line, i) => ({ ...line, id: blockId(tag, i + 1) }) as Block);
}

/** The block records that put the text on a page, to merge into a card's content. */
export function pageBlockRecords(
  page: string,
  text: string,
  tag = "blk",
): Record<string, Record<string, unknown>> {
  const all = blocks(text, tag);
  const orders = keysBetween(undefined, undefined, all.length);
  return Object.fromEntries(
    all.map(({ id, ...content }, i) => [
      id,
      { type: "block", page, order: orders[i]!, ...content },
    ]),
  );
}
