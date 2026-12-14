import { Schema } from "effect";
import { z } from "zod";
import type { CanvasOp, CardContent, RecordValue } from "../../../../canvas-records/contract.ts";
import { keyBetween, keysBetween } from "../../../../canvas-records/order.ts";
import type { CardTools } from "../../../../canvas-records/card-types.ts";
import {
  clampImageWidth,
  extractHeadings,
  extractImageIds,
  extractPageLinks,
  IMAGE_FLOATS,
  isRichKind,
  isSafeHref,
  MAX_IMAGE_WIDTH,
  MIN_IMAGE_WIDTH,
  normalizeInlines,
  pageBlocks,
  RICH_KINDS,
  strayBlockIds,
  unusedImageIds,
  wordCount,
  type BlockContent,
  type Inline,
  type StoredBlock,
} from "./blocks.ts";
import {
  childrenOf,
  descendantsOf,
  imagesOf,
  MAX_BLOCK_TEXT,
  MAX_IMAGE_CAPTION,
  MAX_PAGE_TITLE,
  pagesOf,
  type BlockRecord,
  type NotebookContent,
  type PageRecord,
} from "./contract.ts";
import { flattenedTree } from "./layout.ts";
import { searchNotebook } from "./search.ts";

const AUTO_BLOCKS_MAX_PAGES = 12;
const AUTO_BLOCKS_MAX_BYTES = 32 * 1024;
const MAX_BLOCKS_PER_CHANGE = 500;

const Ref = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/));
const RecordName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40));
const Title = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_PAGE_TITLE));
const Text = Schema.String.check(Schema.isMaxLength(MAX_BLOCK_TEXT));

const InlineInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Text,
    bold: Schema.optionalKey(Schema.Boolean),
    italic: Schema.optionalKey(Schema.Boolean),
    href: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("pageLink"), pageId: RecordName }),
]);

/** A block as an agent writes it. Which fields count depends on `kind`. */
const BlockInput = Schema.Struct({
  kind: Schema.Literals([...RICH_KINDS, "code", "divider", "image"]),
  text: Schema.optionalKey(Text),
  inlines: Schema.optionalKey(Schema.Array(InlineInput)),
  lang: Schema.optionalKey(Schema.String),
  imageId: Schema.optionalKey(RecordName),
  caption: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_IMAGE_CAPTION))),
  width: Schema.optionalKey(Schema.Number),
  float: Schema.optionalKey(Schema.Literals(IMAGE_FLOATS)),
});
type BlockInput = typeof BlockInput.Type;
const BlockInputs = Schema.Array(BlockInput).check(Schema.isMaxLength(MAX_BLOCKS_PER_CHANGE));

const AddPage = Schema.Struct({
  action: Schema.Literal("add_page"),
  ref: Schema.optionalKey(Ref),
  parentId: Schema.optionalKey(Schema.NullOr(RecordName)),
  after: Schema.optionalKey(RecordName),
  before: Schema.optionalKey(RecordName),
  title: Title,
  blocks: Schema.optionalKey(BlockInputs),
});

const UpdatePage = Schema.Struct({
  action: Schema.Literal("update_page"),
  id: RecordName,
  title: Schema.optionalKey(Title),
  blocks: Schema.optionalKey(BlockInputs),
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

const AddBlocks = Schema.Struct({
  action: Schema.Literal("add_blocks"),
  page: RecordName,
  after: Schema.optionalKey(RecordName),
  before: Schema.optionalKey(RecordName),
  blocks: BlockInputs.check(Schema.isMinLength(1)),
});

const UpdateBlock = Schema.Struct({
  action: Schema.Literal("update_block"),
  id: RecordName,
  block: BlockInput,
});

const MoveBlock = Schema.Struct({
  action: Schema.Literal("move_block"),
  id: RecordName,
  page: Schema.optionalKey(RecordName),
  after: Schema.optionalKey(RecordName),
  before: Schema.optionalKey(RecordName),
});

const RemoveBlocks = Schema.Struct({
  action: Schema.Literal("remove_blocks"),
  ids: Schema.Array(RecordName).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_BLOCKS_PER_CHANGE),
  ),
});

const Change = Schema.Union([
  AddPage,
  UpdatePage,
  MovePage,
  RemovePage,
  AddBlocks,
  UpdateBlock,
  MoveBlock,
  RemoveBlocks,
]);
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

function assertBlock(work: NotebookContent, id: string): BlockRecord {
  const rec = work[id];
  if (rec?.type !== "block") throw new ToolError(`${id} is not a block.`);
  return rec;
}

/** `work` changes in place, and `pageBlocks` remembers what it read from a content object. */
function blocksOn(work: NotebookContent, pageId: string): StoredBlock[] {
  return pageBlocks({ ...work }, pageId);
}

/** Checks one block an agent wrote and returns it the way it is saved. */
function readBlock(
  input: BlockInput,
  work: NotebookContent,
  refs: ReadonlyMap<string, string>,
): BlockContent {
  const { kind } = input;
  if (kind === "divider") return { kind };
  if (kind === "code") {
    const lang = input.lang ?? "";
    if (!/^[A-Za-z0-9_+-]{0,32}$/.test(lang))
      throw new ToolError(`"${lang}" is not a code language name.`);
    return { kind, lang, text: (input.text ?? "").replace(/\r\n?/g, "\n") };
  }
  if (kind === "image") {
    if (!input.imageId || work[input.imageId]?.type !== "image")
      throw new ToolError(`Image ${input.imageId ?? ""} does not exist in this notebook.`);
    if (
      input.width !== undefined &&
      !(input.width >= MIN_IMAGE_WIDTH && input.width <= MAX_IMAGE_WIDTH)
    )
      throw new ToolError(
        `An image width is ${MIN_IMAGE_WIDTH} to ${MAX_IMAGE_WIDTH} percent of the text width, not ${input.width}.`,
      );
    return {
      kind,
      imageId: input.imageId,
      caption: oneLine(input.caption ?? ""),
      ...(input.width === undefined ? {} : { width: clampImageWidth(input.width) }),
      ...(input.float ? { float: input.float } : {}),
    };
  }
  if (!isRichKind(kind)) throw new ToolError(`${kind} is not a block kind.`);
  if (input.text !== undefined && input.inlines !== undefined)
    throw new ToolError("A block takes text or inlines, not both.");
  const inlines: Inline[] = (
    input.inlines ?? (input.text ? [{ type: "text" as const, text: input.text }] : [])
  ).map((node) => {
    if (node.type === "pageLink") {
      const pageId = resolveRef(node.pageId, work, refs);
      assertPage(work, pageId);
      return { type: "pageLink", pageId };
    }
    if (node.href !== undefined && !isSafeHref(node.href))
      throw new ToolError(`A link must start with http://, https:// or mailto:, not ${node.href}.`);
    // A line break ends a block, so text inside one has none.
    return { ...node, text: oneLine(node.text) };
  });
  return { kind, inlines: normalizeInlines(inlines) };
}

function oneLine(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, " ");
}

/** A block as an agent reads it. Text without formatting is given as plain `text`. */
function describeBlock({ order: _order, ...block }: StoredBlock) {
  if (!("inlines" in block)) return block;
  const { id, kind, inlines } = block;
  const only = inlines[0];
  const plain =
    inlines.length === 0 ||
    (inlines.length === 1 && only?.type === "text" && !only.bold && !only.italic && !only.href);
  return plain ? { id, kind, text: only?.type === "text" ? only.text : "" } : { id, kind, inlines };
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

/**
 * The order keys on each side of where new blocks go on a page: after `afterId`, before
 * `beforeId`, or at the end of the page when neither is given.
 */
function blockGap(
  work: NotebookContent,
  pageId: string,
  excludeId: string | undefined,
  afterId: string | undefined,
  beforeId: string | undefined,
): [string | undefined, string | undefined] {
  const blocks = blocksOn(work, pageId).filter((block) => block.id !== excludeId);
  const at = (id: string) => {
    const index = blocks.findIndex((block) => block.id === id);
    if (index === -1) throw new ToolError(`Block ${id} is not on page ${pageId}.`);
    return index;
  };
  if (afterId) {
    const index = at(afterId);
    if (beforeId && at(beforeId) !== index + 1)
      throw new ToolError("after and before must be blocks that follow each other.");
    return [blocks[index]!.order, blocks[index + 1]?.order];
  }
  if (beforeId) {
    const index = at(beforeId);
    return [blocks[index - 1]?.order, blocks[index]!.order];
  }
  return [blocks.at(-1)?.order, undefined];
}

export function describeNotebook(content: CardContent, input: Record<string, unknown>) {
  const ordered = flattenedTree(content);
  const images = imagesOf(content);
  const described = new Map(
    ordered.map(({ id }) => [id, pageBlocks(content, id).map(describeBlock)]),
  );
  const totalBytes = [...described.values()].reduce(
    (sum, blocks) => sum + Buffer.byteLength(JSON.stringify(blocks)),
    0,
  );
  const requestedIds = Array.isArray(input.pageIds)
    ? new Set(input.pageIds.filter((id): id is string => typeof id === "string"))
    : null;
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const matchedIds = query ? searchNotebook(content, query).matchingPageIds : null;
  const autoBlocks =
    input.includeBlocks === true ||
    (!requestedIds &&
      !matchedIds &&
      input.includeBlocks !== false &&
      ordered.length <= AUTO_BLOCKS_MAX_PAGES &&
      totalBytes <= AUTO_BLOCKS_MAX_BYTES);

  const resolveTitle = (id: string) => {
    const rec = content[id];
    return rec?.type === "page" ? (rec as PageRecord).title : "Missing page";
  };

  return {
    pageCount: ordered.length,
    pages: ordered.map(({ id, page, depth }) => {
      const blocks = pageBlocks(content, id);
      const includeBlocks =
        autoBlocks || Boolean(requestedIds?.has(id)) || Boolean(matchedIds?.has(id));
      return {
        id,
        ...(page.parentId ? { parentId: page.parentId } : {}),
        depth,
        order: page.order,
        title: page.title,
        headings: extractHeadings(blocks, resolveTitle).map((h) => h.text),
        imageIds: extractImageIds(blocks),
        linksTo: extractPageLinks(blocks),
        wordCount: wordCount(blocks, resolveTitle),
        ...(includeBlocks ? { blocks: described.get(id) } : {}),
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

  const putBlocks = (
    pageId: string,
    inputs: readonly BlockInput[],
    gap: [string | undefined, string | undefined],
  ) => {
    const orders = keysBetween(gap[0], gap[1], inputs.length);
    inputs.forEach((blockInput, i) => {
      const id = `$_b${++anon}`;
      const record = {
        type: "block",
        page: pageId,
        order: orders[i]!,
        ...readBlock(blockInput, work, refs),
      } as BlockRecord;
      work[id] = record;
      ops.push({ op: "put", id, value: record as RecordValue });
    });
  };

  const delBlocks = (pageId: string) => {
    for (const block of blocksOn(work, pageId)) {
      delete work[block.id];
      ops.push({ op: "del", id: block.id });
    }
  };

  for (const change of changes) {
    if (change.action === "add_page") {
      const id = change.ref ? `$${change.ref}` : `$_p${++anon}`;
      if (change.ref) {
        if (refs.has(change.ref)) throw new ToolError(`Duplicate ref $${change.ref}.`);
        refs.set(change.ref, id);
      }
      const parentId = change.parentId ? resolveRef(change.parentId, work, refs) : undefined;
      if (parentId) assertPage(work, parentId);
      const afterId = change.after ? resolveRef(change.after, work, refs) : undefined;
      const beforeId = change.before ? resolveRef(change.before, work, refs) : undefined;
      const order = computeSiblingOrder(work, parentId, undefined, afterId, beforeId);
      const record: PageRecord = {
        type: "page",
        ...(parentId ? { parentId } : {}),
        order,
        title: change.title,
      };
      work[id] = record;
      ops.push({ op: "put", id, value: record });
      putBlocks(id, change.blocks ?? [], [undefined, undefined]);
      summary.push(`Added page "${change.title}".`);
      continue;
    }

    if (change.action === "update_page") {
      const id = resolveRef(change.id, work, refs);
      const existing = assertPage(work, id);
      const title = change.title !== undefined && change.title !== existing.title;
      if (title) {
        work[id] = { ...existing, title: change.title! };
        ops.push({ op: "set", id, fields: { title: change.title! } });
      }
      if (change.blocks !== undefined) {
        delBlocks(id);
        putBlocks(id, change.blocks, [undefined, undefined]);
      }
      if (title || change.blocks !== undefined)
        summary.push(`Updated page "${change.title ?? existing.title}".`);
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
      const order = computeSiblingOrder(work, nextParentId, id, afterId, beforeId);
      const { parentId: _old, ...rest } = existing;
      work[id] = { ...rest, ...(nextParentId ? { parentId: nextParentId } : {}), order };
      ops.push({ op: "set", id, fields: { parentId: nextParentId ?? null, order } });
      summary.push(`Moved page "${existing.title}".`);
      continue;
    }

    if (change.action === "remove_page") {
      const id = resolveRef(change.id, work, refs);
      const existing = assertPage(work, id);
      const removePage = (pageId: string) => {
        delBlocks(pageId);
        delete work[pageId];
        ops.push({ op: "del", id: pageId });
      };
      const directKids = childrenOf(work, id);
      if (directKids.length > 0 && change.cascade) {
        const desc = [...descendantsOf(work, id)];
        for (const descId of desc) removePage(descId);
        removePage(id);
        summary.push(`Removed page "${existing.title}" and ${desc.length} subpages.`);
        continue;
      }
      if (directKids.length > 0) {
        const promotedParent = existing.parentId;
        let lastOrder = childrenOf(work, promotedParent)
          .filter(([siblingId]) => siblingId !== id)
          .at(-1)?.[1].order;
        for (const [kidId, kidPage] of directKids) {
          const order = keyBetween(lastOrder, undefined);
          lastOrder = order;
          const { parentId: _old, ...rest } = kidPage;
          work[kidId] = { ...rest, ...(promotedParent ? { parentId: promotedParent } : {}), order };
          ops.push({ op: "set", id: kidId, fields: { parentId: promotedParent ?? null, order } });
        }
        warnings.push(
          `Reparented ${directKids.length} child ${directKids.length === 1 ? "page" : "pages"} of "${existing.title}" to its parent. Pass cascade: true to delete subtrees.`,
        );
      }
      removePage(id);
      summary.push(`Removed page "${existing.title}".`);
      continue;
    }

    if (change.action === "add_blocks") {
      const pageId = resolveRef(change.page, work, refs);
      const page = assertPage(work, pageId);
      putBlocks(
        pageId,
        change.blocks,
        blockGap(work, pageId, undefined, change.after, change.before),
      );
      const count = change.blocks.length;
      summary.push(`Added ${count} ${count === 1 ? "block" : "blocks"} to "${page.title}".`);
      continue;
    }

    if (change.action === "update_block") {
      const existing = assertBlock(work, change.id);
      const next = readBlock(change.block, work, refs) as Record<string, unknown>;
      const {
        type: _type,
        page,
        order,
        ...old
      } = existing as BlockRecord & Record<string, unknown>;
      const fields: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(next))
        if (JSON.stringify(old[field]) !== JSON.stringify(value)) fields[field] = value;
      // A block that changes kind drops the fields only its old kind had.
      for (const field of Object.keys(old)) if (!(field in next)) fields[field] = null;
      if (!Object.keys(fields).length) continue;
      work[change.id] = { type: "block", page, order, ...next } as BlockRecord;
      ops.push({ op: "set", id: change.id, fields: fields as RecordValue });
      summary.push(`Updated a block on "${assertPage(work, page).title}".`);
      continue;
    }

    if (change.action === "move_block") {
      const existing = assertBlock(work, change.id);
      const pageId = change.page ? resolveRef(change.page, work, refs) : existing.page;
      const page = assertPage(work, pageId);
      const [before, after] = blockGap(work, pageId, change.id, change.after, change.before);
      const order = keyBetween(before, after);
      work[change.id] = { ...existing, page: pageId, order };
      ops.push({
        op: "set",
        id: change.id,
        fields: pageId === existing.page ? { order } : { page: pageId, order },
      });
      summary.push(`Moved a block on "${page.title}".`);
      continue;
    }

    for (const id of new Set(change.ids)) {
      assertBlock(work, id);
      delete work[id];
      ops.push({ op: "del", id });
    }
    summary.push(`Removed ${change.ids.length} ${change.ids.length === 1 ? "block" : "blocks"}.`);
  }

  // Images no block shows any more go too, so SQLite can reclaim their bytes once history
  // rolls past them. Undo restores both the record and the bytes.
  for (const id of [...strayBlockIds({ ...work }), ...unusedImageIds(work)]) {
    if (!work[id]) continue;
    delete work[id];
    ops.push({ op: "del", id });
  }

  if (!ops.length) {
    const count = pagesOf(work).length;
    throw new ToolError(`No notebook changes were needed (${count} pages unchanged).`);
  }

  return { ops, warnings, summary };
}

const BLOCK_FORMAT =
  'A page is a list of blocks. A block is {"kind", ...}: kind paragraph, h1, h2, h3, quote, bullet or ordered takes "text" (plain) or "inlines" (formatted); kind code takes "text" and an optional "lang"; kind divider takes nothing; kind image takes "imageId", an optional "caption", an optional "width" (20 to 100, percent of the text width; without it the image keeps its own size) and an optional "float" ("left" or "right", which lets the text after it flow beside it). Inlines are {"type":"text","text",bold?,italic?,href?} and {"type":"pageLink","pageId"}. One block is one line: list items that follow each other make a list, and there is no Markdown.';

export const notebookTools: CardTools = {
  read: {
    name: "read_notebook",
    label: "Read notebook",
    description: `Read the notebook tree outline, image metadata, and the blocks of its pages. Small notebooks include every page's blocks automatically; pass pageIds, query, or includeBlocks: true for larger notebooks. ${BLOCK_FORMAT}`,
    input: {
      pageIds: z.array(z.string()).max(50).optional(),
      query: z.string().max(200).optional(),
      includeBlocks: z.boolean().optional(),
    },
    picture: false,
  },
  edit: {
    name: "edit_notebook",
    label: "Edit notebook",
    description: `Apply changes to the notebook. Pages: add_page {title, blocks?, parentId?, after?, before?, ref?}, update_page {id, title?, blocks?} (blocks replaces everything on the page), move_page {id, parentId, after?, before?}, remove_page {id, cascade?}. Blocks: add_blocks {page, blocks, after?, before?} (after and before are block IDs; without them the blocks go at the end), update_block {id, block}, move_block {id, page?, after?, before?}, remove_blocks {ids}. Name a page added earlier in the same call with $ref, also in a pageLink. ${BLOCK_FORMAT}`,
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
