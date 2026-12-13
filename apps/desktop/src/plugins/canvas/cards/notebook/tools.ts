import { Schema } from "effect";
import { z } from "zod";
import type { CanvasOp, CardContent } from "../../contract.ts";
import { keyBetween } from "../../order.ts";
import type { CardTools } from "../types.ts";
import {
  childrenOf,
  descendantsOf,
  imagesOf,
  MAX_PAGE_BODY,
  MAX_PAGE_TITLE,
  pagesOf,
  type NotebookContent,
  type PageRecord,
} from "./contract.ts";
import {
  extractHeadings,
  extractImageIds,
  extractPageLinks,
  parseMarkdown,
  wordCount,
} from "./doc.ts";
import { flattenedTree } from "./layout.ts";
import { searchNotebook } from "./search.ts";

const AUTO_BODY_MAX_PAGES = 12;
const AUTO_BODY_MAX_BYTES = 32 * 1024;

const Ref = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/));
const RecordName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40));
const Title = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PAGE_TITLE));
const Body = Schema.String.check(Schema.isMaxLength(MAX_PAGE_BODY));

const AddPage = Schema.Struct({
  action: Schema.Literal("add_page"),
  ref: Schema.optionalKey(Ref),
  parentId: Schema.optionalKey(Schema.NullOr(RecordName)),
  after: Schema.optionalKey(RecordName),
  before: Schema.optionalKey(RecordName),
  title: Title,
  body: Schema.optionalKey(Body),
});

const UpdatePage = Schema.Struct({
  action: Schema.Literal("update_page"),
  id: RecordName,
  title: Schema.optionalKey(Title),
  body: Schema.optionalKey(Body),
});

const MovePage = Schema.Struct({
  action: Schema.Literal("move_page"),
  id: RecordName,
  parentId: Schema.NullOr(RecordName),
  after: Schema.optionalKey(RecordName),
  before: Schema.optionalKey(RecordName),
});

const RemovePage = Schema.Struct({
  action: Schema.Literal("remove_page"),
  id: RecordName,
  cascade: Schema.optionalKey(Schema.Boolean),
});

const Change = Schema.Union([AddPage, UpdatePage, MovePage, RemovePage]);
const Changes = Schema.Array(Change).check(Schema.isMinLength(1), Schema.isMaxLength(50));
type Change = typeof Change.Type;

const decodeChanges = Schema.decodeUnknownSync(Changes, { onExcessProperty: "error" });

class ToolError extends Error {}

function resolveRef(
  name: string,
  work: NotebookContent,
  refs: ReadonlyMap<string, string>,
): string {
  if (name.startsWith("$")) {
    const key = name.slice(1);
    const id = refs.get(key);
    if (!id) throw new ToolError(`Unknown reference ${name}.`);
    return id;
  }
  if (!work[name]) throw new ToolError(`Page ${name} does not exist.`);
  return name;
}

function assertPage(work: NotebookContent, id: string): PageRecord {
  const rec = work[id];
  if (rec?.type !== "page") throw new ToolError(`${id} is not a page.`);
  return rec;
}

function assertBodyRefsValid(work: NotebookContent, body: string) {
  const doc = parseMarkdown(body);
  for (const imageId of extractImageIds(doc)) {
    if (work[imageId]?.type !== "image") {
      throw new ToolError(`Referenced image ${imageId} does not exist in this notebook.`);
    }
  }
  for (const linkedPageId of extractPageLinks(doc)) {
    if (linkedPageId.startsWith("$")) {
      throw new ToolError(
        `Page link [[page:${linkedPageId}]] cannot use a $ref; create the page first and link it in a follow-up edit_notebook call.`,
      );
    }
    if (work[linkedPageId]?.type !== "page") {
      throw new ToolError(`Referenced page ${linkedPageId} does not exist in this notebook.`);
    }
  }
}

function collectUnusedImageIds(work: NotebookContent): string[] {
  const used = new Set<string>();
  for (const rec of Object.values(work)) {
    if (rec.type !== "page") continue;
    for (const imageId of extractImageIds(parseMarkdown(rec.body))) used.add(imageId);
  }
  const unused: string[] = [];
  for (const [id, rec] of Object.entries(work)) {
    if (rec.type === "image" && !used.has(id)) unused.push(id);
  }
  return unused;
}

function computeSiblingOrder(
  work: NotebookContent,
  parentId: string | undefined,
  excludeId: string | undefined,
  afterId: string | undefined,
  beforeId: string | undefined,
): string {
  const siblings = childrenOf(work, parentId).filter(([id]) => id !== excludeId);
  if (afterId && beforeId) {
    const afterPage = assertPage(work, afterId);
    const beforePage = assertPage(work, beforeId);
    if (afterPage.parentId !== parentId || beforePage.parentId !== parentId) {
      throw new ToolError("after and before must belong to the same parent.");
    }
    return keyBetween(afterPage.order, beforePage.order);
  }
  if (afterId) {
    const idx = siblings.findIndex(([id]) => id === afterId);
    if (idx === -1) throw new ToolError(`Sibling ${afterId} is not under the target parent.`);
    return keyBetween(siblings[idx]![1].order, siblings[idx + 1]?.[1].order);
  }
  if (beforeId) {
    const idx = siblings.findIndex(([id]) => id === beforeId);
    if (idx === -1) throw new ToolError(`Sibling ${beforeId} is not under the target parent.`);
    return keyBetween(siblings[idx - 1]?.[1].order, siblings[idx]![1].order);
  }
  return keyBetween(siblings.at(-1)?.[1].order, undefined);
}

export function describeNotebook(content: CardContent, input: Record<string, unknown>) {
  const ordered = flattenedTree(content);
  const images = imagesOf(content);
  const totalBytes = ordered.reduce((sum, row) => sum + Buffer.byteLength(row.page.body), 0);
  const requestedIds = Array.isArray(input.pageIds)
    ? new Set(input.pageIds.filter((id): id is string => typeof id === "string"))
    : null;
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const matchedIds = query ? searchNotebook(content, query).matchingPageIds : null;
  const autoBodies =
    input.includeBodies === true ||
    (!requestedIds &&
      !matchedIds &&
      input.includeBodies !== false &&
      ordered.length <= AUTO_BODY_MAX_PAGES &&
      totalBytes <= AUTO_BODY_MAX_BYTES);

  const resolveTitle = (id: string) => {
    const rec = content[id];
    return rec?.type === "page" ? (rec as PageRecord).title : "Missing page";
  };

  return {
    pageCount: ordered.length,
    pages: ordered.map(({ id, page, depth }) => {
      const doc = parseMarkdown(page.body);
      const includeBody =
        autoBodies || Boolean(requestedIds?.has(id)) || Boolean(matchedIds?.has(id));
      return {
        id,
        ...(page.parentId ? { parentId: page.parentId } : {}),
        depth,
        order: page.order,
        title: page.title,
        headings: extractHeadings(doc, resolveTitle).map((h) => h.text),
        imageIds: extractImageIds(doc),
        linksTo: extractPageLinks(doc),
        wordCount: wordCount(doc, resolveTitle),
        ...(includeBody ? { body: page.body } : {}),
      };
    }),
    images: Object.entries(images).map(([id, img]) => ({
      id,
      mime: img.mime,
      w: img.w,
      h: img.h,
    })),
  };
}

export function planNotebookEdit(content: CardContent, input: unknown) {
  let changes: readonly Change[];
  try {
    changes = decodeChanges(input);
  } catch (error) {
    throw new ToolError(
      `The changes are not valid: ${error instanceof Error ? error.message.slice(0, 600) : ""}`,
    );
  }

  const work: NotebookContent = { ...(content as NotebookContent) };
  const ops: CanvasOp[] = [];
  const warnings: string[] = [];
  const summary: string[] = [];
  const refs = new Map<string, string>();
  let anon = 0;

  for (const change of changes) {
    if (change.action === "add_page") {
      const id = change.ref ? `$${change.ref}` : `$_p${++anon}`;
      if (change.ref) {
        if (refs.has(change.ref)) throw new ToolError(`Duplicate ref $${change.ref}.`);
        refs.set(change.ref, id);
      }
      const parentId =
        change.parentId && change.parentId !== null
          ? resolveRef(change.parentId, work, refs)
          : undefined;
      if (parentId) assertPage(work, parentId);
      const afterId = change.after ? resolveRef(change.after, work, refs) : undefined;
      const beforeId = change.before ? resolveRef(change.before, work, refs) : undefined;
      const body = change.body ?? "";
      assertBodyRefsValid(work, body);
      const order = computeSiblingOrder(work, parentId, undefined, afterId, beforeId);
      const record: PageRecord = {
        type: "page",
        ...(parentId ? { parentId } : {}),
        order,
        title: change.title,
        body,
      };
      work[id] = record;
      ops.push({ op: "put", id, value: record });
      summary.push(`Added page "${change.title}".`);
      continue;
    }

    if (change.action === "update_page") {
      const id = resolveRef(change.id, work, refs);
      const existing = assertPage(work, id);
      const fields: Record<string, string> = {};
      if (change.title !== undefined && change.title !== existing.title) {
        fields.title = change.title;
      }
      if (change.body !== undefined && change.body !== existing.body) {
        assertBodyRefsValid(work, change.body);
        fields.body = change.body;
      }
      if (!Object.keys(fields).length) continue;
      work[id] = { ...existing, ...fields };
      ops.push({ op: "set", id, fields });
      summary.push(`Updated page "${fields.title ?? existing.title}".`);
      continue;
    }

    if (change.action === "move_page") {
      const id = resolveRef(change.id, work, refs);
      const existing = assertPage(work, id);
      const nextParentId =
        change.parentId !== null ? resolveRef(change.parentId, work, refs) : undefined;
      if (nextParentId) {
        assertPage(work, nextParentId);
        if (nextParentId === id || descendantsOf(work, id).has(nextParentId)) {
          throw new ToolError(`Cannot move page ${id} under itself or one of its descendants.`);
        }
      }
      const afterId = change.after ? resolveRef(change.after, work, refs) : undefined;
      const beforeId = change.before ? resolveRef(change.before, work, refs) : undefined;
      const nextOrder = computeSiblingOrder(work, nextParentId, id, afterId, beforeId);
      const fields: Record<string, string | null> = {
        parentId: nextParentId ?? null,
        order: nextOrder,
      };
      const moved: PageRecord = nextParentId
        ? {
            type: "page",
            parentId: nextParentId,
            order: nextOrder,
            title: existing.title,
            body: existing.body,
          }
        : {
            type: "page",
            order: nextOrder,
            title: existing.title,
            body: existing.body,
          };
      work[id] = moved;
      ops.push({ op: "set", id, fields });
      summary.push(`Moved page "${existing.title}".`);
      continue;
    }

    if (change.action === "remove_page") {
      const id = resolveRef(change.id, work, refs);
      const existing = assertPage(work, id);
      const directKids = childrenOf(work, id);
      if (directKids.length > 0 && change.cascade) {
        const desc = [...descendantsOf(work, id)];
        for (const descId of desc) {
          delete work[descId];
          ops.push({ op: "del", id: descId });
        }
        delete work[id];
        ops.push({ op: "del", id });
        summary.push(`Removed page "${existing.title}" and ${desc.length} subpages.`);
      } else {
        if (directKids.length > 0) {
          const promotedParent = existing.parentId;
          let lastOrder = childrenOf(work, promotedParent)
            .filter(([siblingId]) => siblingId !== id)
            .at(-1)?.[1].order;
          for (const [kidId, kidPage] of directKids) {
            const nextOrder = keyBetween(lastOrder, undefined);
            lastOrder = nextOrder;
            const promoted: PageRecord = promotedParent
              ? {
                  type: "page",
                  parentId: promotedParent,
                  order: nextOrder,
                  title: kidPage.title,
                  body: kidPage.body,
                }
              : {
                  type: "page",
                  order: nextOrder,
                  title: kidPage.title,
                  body: kidPage.body,
                };
            work[kidId] = promoted;
            ops.push({
              op: "set",
              id: kidId,
              fields: { parentId: promotedParent ?? null, order: nextOrder },
            });
          }
          warnings.push(
            `Reparented ${directKids.length} child ${directKids.length === 1 ? "page" : "pages"} of "${existing.title}" to its parent. Pass cascade: true to delete subtrees.`,
          );
        }
        delete work[id];
        ops.push({ op: "del", id });
        summary.push(`Removed page "${existing.title}".`);
      }
    }
  }

  // Delete image records no longer referenced by any surviving page so SQLite GC can reclaim
  // their blobs once history rolls past them (Undo still restores both record and blob).
  for (const imageId of collectUnusedImageIds(work)) {
    delete work[imageId];
    ops.push({ op: "del", id: imageId });
  }

  if (!ops.length) {
    // Allow a no-op update only if there was genuinely nothing to change.
    const count = pagesOf(work).length;
    throw new ToolError(`No notebook changes were needed (${count} pages unchanged).`);
  }

  return { ops, warnings, summary };
}

export const notebookTools: CardTools = {
  read: {
    name: "read_notebook",
    label: "Read notebook",
    description:
      "Read the notebook tree outline, image metadata, and page Markdown bodies. Small notebooks include all bodies automatically; pass pageIds, query, or includeBodies: true for larger notebooks.",
    input: {
      pageIds: z.array(z.string()).max(50).optional(),
      query: z.string().max(200).optional(),
      includeBodies: z.boolean().optional(),
    },
    picture: false,
  },
  edit: {
    name: "edit_notebook",
    label: "Edit notebook",
    description:
      "Apply changes to the notebook: add_page, update_page, move_page, or remove_page. Reference pages added earlier in the same call with $ref, and link pages in Markdown with [[page:<id>]].",
  },
  describe: describeNotebook,
  plan: (content, changes) => {
    try {
      return planNotebookEdit(content, changes);
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : "Could not plan notebook edit.",
      };
    }
  },
};
