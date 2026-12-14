import type { CanvasOp, CardContent, RecordValue } from "../../../../canvas-records/contract.ts";
import { byOrder, keysBetween } from "../../../../canvas-records/order.ts";
import type { BlockRecord } from "./contract.ts";

/**
 * What a Notebook page says, as data. A page is a list of blocks, and each block is one
 * stored record. No DOM, React or Electron, so the editor, the tree view, search, the board
 * picture and the Card Chat tools all read pages the same way.
 */

export type TextRun = {
  type: "text";
  text: string;
  bold?: boolean;
  italic?: boolean;
  href?: string;
};

export type PageLinkAtom = {
  type: "pageLink";
  pageId: string;
};

export type Inline = TextRun | PageLinkAtom;

export const RICH_KINDS = ["paragraph", "h1", "h2", "h3", "quote", "bullet", "ordered"] as const;
export type RichKind = (typeof RICH_KINDS)[number];

export type RichContent = { kind: RichKind; inlines: Inline[] };
export type CodeContent = { kind: "code"; lang: string; text: string };
export type DividerContent = { kind: "divider" };
export const IMAGE_FLOATS = ["left", "right"] as const;
export type ImageFloat = (typeof IMAGE_FLOATS)[number];
export const MIN_IMAGE_WIDTH = 20;
export const MAX_IMAGE_WIDTH = 100;
/**
 * `width` is how much of the page's text width the image takes, in whole percent. Without
 * it the image is drawn at its own size, and never wider than the text. `float` puts the
 * image at one side with the text after it flowing past; without it the image has a row
 * to itself.
 */
export type ImageContent = {
  kind: "image";
  imageId: string;
  caption: string;
  width?: number;
  float?: ImageFloat;
};
/** What one block says, without which block it is. Copied text is a list of these. */
export type BlockContent = RichContent | CodeContent | DividerContent | ImageContent;
export type Block = BlockContent & { id: string };
/** A block as it is saved, with its place among the page's blocks. */
export type StoredBlock = Block & { order: string };

export const SAFE_HREF = /^(?:https?:\/\/|mailto:)/i;

export function isSafeHref(href: string): boolean {
  return SAFE_HREF.test(href.trim());
}

/** A width an image can have: a whole percent between the smallest and the full text width. */
export function clampImageWidth(width: number): number {
  return Math.max(MIN_IMAGE_WIDTH, Math.min(MAX_IMAGE_WIDTH, Math.round(width)));
}

/** How much one arrow key press on an image's corner changes its width, in percent. */
export const IMAGE_WIDTH_STEP = 10;

/**
 * The width one step narrower or wider than `from`, the width the image is drawn at. Null
 * when there is no such width: a picture drawn narrower than the narrowest width cannot
 * shrink, and one at full width cannot grow.
 */
export function steppedImageWidth(from: number, direction: 1 | -1): number | null {
  const step = IMAGE_WIDTH_STEP;
  const width = clampImageWidth(
    direction > 0 ? Math.floor(from / step) * step + step : Math.ceil(from / step) * step - step,
  );
  return (direction > 0 ? width > from : width < from) ? width : null;
}

export function isRichKind(kind: string): kind is RichKind {
  return (RICH_KINDS as readonly string[]).includes(kind);
}

function sameMarks(a: TextRun, b: TextRun): boolean {
  return (
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.italic) === Boolean(b.italic) &&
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

/** The fields of a block that say something, in the form they are saved in. */
export function blockContent(block: BlockContent): BlockContent {
  switch (block.kind) {
    case "code":
      return { kind: "code", lang: block.lang, text: block.text };
    case "divider":
      return { kind: "divider" };
    case "image":
      return {
        kind: "image",
        imageId: block.imageId,
        caption: block.caption,
        ...(block.width === undefined ? {} : { width: block.width }),
        ...(block.float ? { float: block.float } : {}),
      };
    default:
      return { kind: block.kind, inlines: block.inlines };
  }
}

const pageCache = new WeakMap<CardContent, Map<string, StoredBlock[]>>();

function blocksByPage(content: CardContent): Map<string, StoredBlock[]> {
  const cached = pageCache.get(content);
  if (cached) return cached;
  const pages = new Map<string, StoredBlock[]>();
  for (const [id, record] of Object.entries(content)) {
    if (record.type !== "block") continue;
    const { type: _type, page, ...rest } = record as BlockRecord;
    const list = pages.get(page) ?? [];
    list.push({ id, ...rest } as StoredBlock);
    pages.set(page, list);
  }
  for (const list of pages.values())
    list.sort((a, b) => byOrder(a.order, b.order) || a.id.localeCompare(b.id));
  pageCache.set(content, pages);
  return pages;
}

const NO_BLOCKS: StoredBlock[] = [];

/** The blocks of one page, first to last. A new page has none. */
export function pageBlocks(content: CardContent, pageId: string): StoredBlock[] {
  return blocksByPage(content).get(pageId) ?? NO_BLOCKS;
}

/** Blocks whose page is gone, which a guarded undo of a page can leave behind. */
export function strayBlockIds(content: CardContent): string[] {
  return [...blocksByPage(content)]
    .filter(([pageId]) => content[pageId]?.type !== "page")
    .flatMap(([, blocks]) => blocks.map((block) => block.id));
}

/** True for a page nobody wrote on yet. */
export function isBlankPage(blocks: readonly BlockContent[]): boolean {
  return blocks.every((block) => block.kind === "paragraph" && block.inlines.length === 0);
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
  blocks: readonly BlockContent[],
  resolvePageTitle?: (pageId: string) => string,
): { level: 1 | 2 | 3; text: string }[] {
  const out: { level: 1 | 2 | 3; text: string }[] = [];
  for (const block of blocks) {
    if (block.kind !== "h1" && block.kind !== "h2" && block.kind !== "h3") continue;
    const text = inlinePlainText(block.inlines, resolvePageTitle).trim();
    if (text) out.push({ level: Number(block.kind[1]) as 1 | 2 | 3, text });
  }
  return out;
}

export function extractImageIds(blocks: readonly BlockContent[]): string[] {
  const ids = new Set<string>();
  for (const block of blocks) if (block.kind === "image") ids.add(block.imageId);
  return [...ids];
}

export function extractPageLinks(blocks: readonly BlockContent[]): string[] {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (!("inlines" in block)) continue;
    for (const node of block.inlines) if (node.type === "pageLink") ids.add(node.pageId);
  }
  return [...ids];
}

export function extractPlainText(
  blocks: readonly BlockContent[],
  resolvePageTitle?: (pageId: string) => string,
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    const text =
      block.kind === "code"
        ? block.text
        : block.kind === "image"
          ? block.caption
          : block.kind === "divider"
            ? ""
            : inlinePlainText(block.inlines, resolvePageTitle);
    if (text.trim()) parts.push(text.trim());
  }
  return parts.join("\n");
}

export function wordCount(
  blocks: readonly BlockContent[],
  resolvePageTitle?: (pageId: string) => string,
): number {
  const text = extractPlainText(blocks, resolvePageTitle).trim();
  return text ? text.split(/\s+/).length : 0;
}

/** The image records that no block of any page shows. */
export function unusedImageIds(content: CardContent): string[] {
  const used = new Set<string>();
  for (const record of Object.values(content))
    if (record.type === "block" && record.kind === "image") used.add(record.imageId as string);
  return Object.entries(content)
    .filter(([id, record]) => record.type === "image" && !used.has(id))
    .map(([id]) => id);
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) =>
    sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}

export function sameBlocks(a: readonly Block[], b: readonly Block[]): boolean {
  return a === b || (a.length === b.length && a.every((block, i) => sameJson(block, b[i])));
}

/** Order keys this long mean many blocks were added in one spot, so the page gets new keys. */
const LONG_KEY = 24;

/**
 * The positions in `keys` of a longest run that already rises, so those blocks keep their
 * keys. `undefined` marks a block with no key yet.
 */
function risingKeys(keys: readonly (string | undefined)[]): Set<number> {
  // tails[n] is the position ending the best rising run of length n + 1 found so far.
  const tails: number[] = [];
  const previous: number[] = [];
  keys.forEach((key, i) => {
    if (key === undefined) return;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (keys[tails[mid]!]! < key) low = mid + 1;
      else high = mid;
    }
    previous[i] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = i;
  });
  const kept = new Set<number>();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]!) kept.add(i);
  return kept;
}

/**
 * Gives every block of `next` an order key. A block that is still in place keeps the key it
 * was saved with, so moving or adding one block writes one key.
 */
function orderBlocks(saved: ReadonlyMap<string, StoredBlock>, next: readonly Block[]): string[] {
  const keys = next.map((block) => saved.get(block.id)?.order);
  const kept = risingKeys(keys);
  const out: string[] = [];
  let before: string | undefined;
  for (let i = 0; i < next.length;) {
    if (kept.has(i)) {
      before = keys[i]!;
      out[i++] = before;
      continue;
    }
    let end = i;
    while (end < next.length && !kept.has(end)) end++;
    const fresh = keysBetween(before, end < next.length ? keys[end] : undefined, end - i);
    for (const key of fresh) out[i++] = key;
  }
  return out.some((key) => key.length > LONG_KEY)
    ? keysBetween(undefined, undefined, next.length)
    : out;
}

/**
 * The ops that turn the saved blocks of a page into `next`, and the blocks as they are saved
 * afterwards. A changed block writes only its changed fields, so two people can change
 * different blocks, or different fields of one block, at the same time.
 */
export function blockOps(
  pageId: string,
  saved: readonly StoredBlock[],
  next: readonly Block[],
): { ops: CanvasOp[]; blocks: StoredBlock[] } {
  const savedById = new Map(saved.map((block) => [block.id, block]));
  const orders = orderBlocks(savedById, next);
  const ops: CanvasOp[] = [];
  const blocks: StoredBlock[] = [];
  const nextIds = new Set<string>();

  next.forEach((block, i) => {
    const after = { ...blockContent(block), order: orders[i]! } as Record<string, unknown>;
    nextIds.add(block.id);
    blocks.push({ id: block.id, ...after } as StoredBlock);
    const before = savedById.get(block.id);
    if (!before) {
      ops.push({ op: "put", id: block.id, value: { type: "block", page: pageId, ...after } });
      return;
    }
    const { id: _id, ...old } = before as StoredBlock & Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(after))
      if (!sameJson(old[field], value)) fields[field] = value;
    // A block that changes kind drops the fields only its old kind had.
    for (const field of Object.keys(old)) if (!(field in after)) fields[field] = null;
    if (Object.keys(fields).length)
      ops.push({ op: "set", id: block.id, fields: fields as RecordValue });
  });
  for (const block of saved) if (!nextIds.has(block.id)) ops.push({ op: "del", id: block.id });
  return { ops, blocks };
}
