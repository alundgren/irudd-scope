import { Schema } from "effect";
import {
  CanvasBlobId,
  CanvasId,
  CanvasImageMime,
  OrderKey,
  type CardContent,
} from "../../contract.ts";
import { byOrder } from "../../order.ts";
import type { CardTypeContract } from "../types.ts";

export const MAX_PAGE_TITLE = 160;
export const MAX_PAGE_BODY = 120_000;
export const MAX_NOTEBOOK_RECORDS = 5000;
export const MAX_IMAGE_DIMENSION = 16_384;

const PageTitle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PAGE_TITLE));
const PageBody = Schema.String.check(Schema.isMaxLength(MAX_PAGE_BODY));
const ImageDimension = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_IMAGE_DIMENSION }),
);

/** One wiki page inside a notebook card. `parentId` is omitted for top-level roots. */
export const PageRecord = Schema.Struct({
  type: Schema.Literal("page"),
  parentId: Schema.optionalKey(CanvasId),
  order: OrderKey,
  title: PageTitle,
  body: PageBody,
});

/** Metadata for a pasted image whose bytes live in SQLite `blobs` + `canvas_blobs`. */
export const ImageRecord = Schema.Struct({
  type: Schema.Literal("image"),
  blobId: CanvasBlobId,
  mime: CanvasImageMime,
  w: ImageDimension,
  h: ImageDimension,
});

const NotebookRecord = Schema.Union([PageRecord, ImageRecord]);

export type PageRecord = typeof PageRecord.Type;
export type ImageRecord = typeof ImageRecord.Type;
export type NotebookRecord = typeof NotebookRecord.Type;
export type NotebookContent = Record<string, NotebookRecord>;

const decodeRecord = Schema.decodeUnknownSync(NotebookRecord, { onExcessProperty: "error" });

export function pagesOf(content: CardContent): [string, PageRecord][] {
  const entries: [string, PageRecord][] = [];
  for (const [id, record] of Object.entries(content)) {
    if (record.type === "page") entries.push([id, record as PageRecord]);
  }
  return entries.sort((a, b) => byOrder(a[1].order, b[1].order) || a[0].localeCompare(b[0]));
}

export function imagesOf(content: CardContent): Record<string, ImageRecord> {
  const out: Record<string, ImageRecord> = {};
  for (const [id, record] of Object.entries(content)) {
    if (record.type === "image") out[id] = record as ImageRecord;
  }
  return out;
}

export function childrenOf(
  content: CardContent,
  parentId: string | undefined,
): [string, PageRecord][] {
  return pagesOf(content).filter(([, page]) => page.parentId === parentId);
}

/** Ancestor page IDs from the root down to the immediate parent of `pageId`. */
export function ancestorsOf(content: CardContent, pageId: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>([pageId]);
  let current = content[pageId];
  while (current?.type === "page" && typeof current.parentId === "string") {
    const parentId = current.parentId;
    if (seen.has(parentId)) break;
    seen.add(parentId);
    chain.push(parentId);
    current = content[parentId];
  }
  return chain.reverse();
}

/** All descendant page IDs under `pageId` (excluding `pageId` itself). */
export function descendantsOf(content: CardContent, pageId: string): Set<string> {
  const byParent = new Map<string, string[]>();
  for (const [id, record] of Object.entries(content)) {
    if (record.type !== "page") continue;
    const parentId = (record as PageRecord).parentId;
    if (!parentId) continue;
    const list = byParent.get(parentId) ?? [];
    list.push(id);
    byParent.set(parentId, list);
  }
  const result = new Set<string>();
  const queue = [...(byParent.get(pageId) ?? [])];
  while (queue.length) {
    const id = queue.shift()!;
    if (id === pageId || result.has(id)) continue;
    result.add(id);
    const kids = byParent.get(id);
    if (kids) queue.push(...kids);
  }
  return result;
}

function check(content: CardContent): string[] {
  const problems: string[] = [];
  for (const [id, record] of Object.entries(content)) {
    if (record.type !== "page") continue;
    const page = record as PageRecord;
    if (page.parentId !== undefined) {
      if (page.parentId === id) {
        problems.push(`Page ${id} cannot be its own parent.`);
        continue;
      }
      // A missing parentId is treated as a root by layout/tree so guarded undo or Undo turn
      // can remove an ancestor without blocking when a person added a child underneath it.
      if (content[page.parentId]?.type !== "page") continue;
      const seen = new Set<string>([id]);
      let cursor: string | undefined = page.parentId;
      while (cursor) {
        if (seen.has(cursor)) {
          problems.push(`Page ${id} is part of a parent cycle.`);
          break;
        }
        seen.add(cursor);
        const parent: Record<string, unknown> | undefined = content[cursor];
        cursor = parent?.type === "page" ? (parent as PageRecord).parentId : undefined;
      }
    }
  }
  return problems;
}

export const notebookCard: CardTypeContract = {
  type: "notebook",
  version: 1,
  label: "Notebook",
  validate: (record) => {
    decodeRecord(record);
  },
  check,
  empty: () => ({}),
  limits: { records: MAX_NOTEBOOK_RECORDS, textChars: MAX_PAGE_BODY },
};
