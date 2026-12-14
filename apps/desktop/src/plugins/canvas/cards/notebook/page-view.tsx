import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import {
  MAX_CANVAS_BLOB_BYTES,
  type CanvasHistoryState,
  type CanvasImageMime,
  type CanvasOp,
  type CanvasWriteResult,
  type CardContent,
} from "../../../../canvas-records/contract.ts";
import { applyOps } from "../../../../canvas-records/changes.ts";
import { byOrder, keyBetween } from "../../../../canvas-records/order.ts";
import {
  blockOps,
  pageBlocks,
  sameBlocks,
  strayBlockIds,
  unusedImageIds,
  type Block,
  type StoredBlock,
} from "./blocks.ts";
import {
  childrenOf,
  descendantsOf,
  MAX_PAGE_TITLE,
  pagesOf,
  type ImageRecord,
  type PageRecord,
} from "./contract.ts";
import type { ActiveFormatState } from "./editor/commands.ts";
import { flattenedTree } from "./layout.ts";
import { createCopiedLines } from "./editor/clipboard.ts";
import { NotebookEditorSurface, type NotebookEditorHandle } from "./editor/surface.tsx";
import type { BlobUrlRegistry } from "./blob-cache.ts";
import type { LightboxImage } from "./lightbox.tsx";
import { NotebookPageHeader } from "./page-header.tsx";
import { NotebookSidebar, type SidebarDropPosition } from "./sidebar.tsx";

const COMMIT_DEBOUNCE_MS = 600;
/** How often a save that can wait looks again for reserved IDs or for main's names. */
const SAVE_RETRY_MS = 50;
/** After this many looks a save goes ahead without reserved IDs, and main names the blocks. */
const SAVE_RETRIES = 20;
const DELETE_NOTICE_MS = 6000;

const DEFAULT_FORMAT: ActiveFormatState = {
  bold: false,
  italic: false,
  href: null,
  blockType: "paragraph",
  headingLevel: null,
};

/** The rows the sidebar shows at the top level, which include a page whose parent is gone. */
function topLevelPages(content: CardContent) {
  return flattenedTree(content).filter((row) => row.depth === 0);
}

/**
 * The page to open once `targetId` and its subpages are deleted: its parent, or for a
 * top-level page the top-level page listed before it. Null when no page would be left.
 */
export function pageAfterDelete(content: CardContent, targetId: string): string | null {
  const target = content[targetId];
  if (target?.type !== "page") return null;
  const doomed = new Set([targetId, ...descendantsOf(content, targetId)]);
  const kept = pagesOf(content).filter(([id]) => !doomed.has(id));
  if (!kept.length) return null;
  const parentId = (target as PageRecord).parentId;
  if (parentId !== undefined && content[parentId]?.type === "page") return parentId;
  const topLevel = topLevelPages(content).map((row) => row.id);
  return (
    topLevel[topLevel.indexOf(targetId) - 1] ??
    topLevel.find((id) => id !== targetId) ??
    kept[0]![0]
  );
}

/**
 * The content once `ops` are applied. `content` can be a moment behind this view's own
 * writes, so an op on a record it does not show yet is skipped.
 */
function afterOps(content: CardContent, ops: readonly CanvasOp[]): CardContent {
  const known = ops.filter((op) => op.op === "put" || content[op.id] !== undefined);
  return applyOps(content, known).content;
}

/**
 * Deletes for the images no page shows and the blocks no page holds once `ops` are applied.
 * An image in `held` stays: it was cut and can still be pasted back.
 */
function cleanupOps(
  content: CardContent,
  ops: readonly CanvasOp[],
  held: readonly string[],
): CanvasOp[] {
  const after = afterOps(content, ops);
  const strays = strayBlockIds(after);
  for (const id of strays) delete after[id];
  const unused = unusedImageIds(after).filter((id) => !held.includes(id));
  return [...strays, ...unused].map((id) => ({ op: "del", id }));
}

/** The saved blocks as the editor holds them, reusing the blocks of `prev` that did not change. */
function draftBlocks(prev: readonly Block[], stored: readonly StoredBlock[]): Block[] {
  const old = new Map(prev.map((block) => [block.id, block]));
  return stored.map(({ order: _order, ...block }) => {
    const same = old.get(block.id);
    return same && sameBlocks([same], [block]) ? same : block;
  });
}

/** `next` with the blocks main has yet to name left as they were last saved. */
function withUnnamed(saved: readonly StoredBlock[], next: readonly StoredBlock[]): StoredBlock[] {
  const unnamed = saved.filter((block) => block.id.startsWith("$"));
  const ids = new Set(unnamed.map((block) => block.id));
  return [...next.filter((block) => !ids.has(block.id)), ...unnamed].sort((a, b) =>
    byOrder(a.order, b.order),
  );
}

/** The blocks under the IDs main gave them, and their pictures under the IDs main gave those. */
function rename<T extends Block>(blocks: readonly T[], names: ReadonlyMap<string, string>): T[] {
  return blocks.map((block) => {
    const id = names.get(block.id);
    const imageId = block.kind === "image" ? names.get(block.imageId) : undefined;
    if (id === undefined && imageId === undefined) return block;
    return { ...block, id: id ?? block.id, ...(imageId === undefined ? {} : { imageId }) };
  });
}

/**
 * Always-editable Open Page view: 40 px aluminium header, collapsible putty Pages sidebar,
 * and centered paper sheet backed by Scope's canvas_history undo stack and SQLite blobs.
 */
export function NotebookPageView({
  tabId,
  cardId,
  pageId,
  page,
  content,
  history,
  blobs,
  editable,
  active,
  sidebarHidden,
  onToggleSidebar,
  onBackToTree,
  onSelectPage,
  onOpenLightbox,
  write,
  step,
  newId,
  onFlush,
  onRegisterClosePopovers,
}: {
  tabId: string;
  cardId: string;
  pageId: string;
  page: PageRecord;
  content: CardContent;
  history: CanvasHistoryState | undefined;
  blobs: BlobUrlRegistry;
  editable: boolean;
  active: boolean;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
  onBackToTree: () => void;
  onSelectPage: (pageId: string) => void;
  onOpenLightbox: (img: LightboxImage) => void;
  write: (label: string, ops: CanvasOp[]) => Promise<CanvasWriteResult> | void;
  step: (direction: "undo" | "redo") => void;
  newId: () => string;
  onFlush: (flush: () => void) => () => void;
  onRegisterClosePopovers: (close: () => boolean) => () => void;
}) {
  const surfaceRef = useRef<NotebookEditorHandle>(null);
  const copies = useMemo(createCopiedLines, []);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const shouldFocusTitleRef = useRef(
    page.title === "Untitled page" && pageBlocks(content, pageId).length === 0,
  );

  const [titleDraft, setTitleDraft] = useState(page.title);
  const [blocksDraft, setBlocksDraft] = useState<Block[]>(() =>
    draftBlocks([], pageBlocks(content, pageId)),
  );
  const contentRef = useRef<CardContent>(content);
  contentRef.current = content;
  const [format, setFormat] = useState<ActiveFormatState>(DEFAULT_FORMAT);
  const [draggingPageId, setDraggingPageId] = useState<string | null>(null);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<{ label: string; text: string } | null>(null);
  useEffect(() => {
    if (!deleteNotice) return;
    const timer = setTimeout(() => setDeleteNotice(null), DELETE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [deleteNotice]);

  // The page as this view last saved or read it, so a change from undo, redo or an agent
  // shows up as a difference.
  const savedRef = useRef<{ pageId: string; title: string; blocks: StoredBlock[] }>({
    pageId,
    title: page.title,
    blocks: pageBlocks(content, pageId),
  });
  const pendingRef = useRef<{
    pageId: string;
    title: string;
    blocks: Block[];
    label: string;
    dirty: boolean;
  }>({ pageId, title: page.title, blocks: blocksDraft, label: "Edit page", dirty: false });
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Blocks this view saved that `content` does not show yet.
  const unseenRef = useRef(new Set<string>());
  // The content the last save was worked out from. Its page is the one before that save, so
  // a difference from `savedRef` there is this view's own save and not someone else's change.
  const beforeSaveRef = useRef<CardContent | null>(null);

  // How many times in a row a save has held off.
  const waitsRef = useRef(0);
  // The IDs main gave to `$` names this view saved, kept until `content` shows the blocks.
  const mainIdsRef = useRef(new Map<string, string>());
  // Main refused a save of new blocks, so the page here no longer matches what is saved.
  const refusedRef = useRef(false);

  /** Sends a save, and keeps the IDs main answers with for the blocks it had to name. */
  const send = useCallback(
    (label: string, ops: CanvasOp[]) => {
      const sent = write(label, ops);
      if (!sent || !ops.some((op) => op.id.startsWith("$"))) return;
      void sent.then((result) => {
        if (!result.ok) refusedRef.current = true;
        else for (const [name, id] of Object.entries(result.refs)) mainIdsRef.current.set(name, id);
      });
    },
    [write],
  );

  /**
   * Saves the title and the changed blocks as one undo step and returns its ops. `extra`
   * joins the same step. `canWait` lets a save that an edit asked for hold off while a new
   * block has no reserved ID yet, or while main is still naming blocks.
   */
  const flushDraft = useCallback(
    (extra: CanvasOp[] = [], canWait = false): CanvasOp[] => {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
      const pending = pendingRef.current;
      const saved = savedRef.current;
      const current = contentRef.current;
      if (!pending.dirty && !extra.length) return [];
      // A block made when no reserved ID was left gets one now. Main then need not name it,
      // and the save shows at once like any other.
      const savedIds = new Set(saved.blocks.map((block) => block.id));
      const isNew = (block: Block) => block.id.startsWith("$") && !savedIds.has(block.id);
      const reserved = new Map<string, string>();
      for (const block of pending.blocks.filter(isNew)) {
        const id = newId();
        if (id.startsWith("$")) break;
        reserved.set(block.id, id);
      }
      if (reserved.size) {
        pending.blocks = rename(pending.blocks, reserved);
        setBlocksDraft(pending.blocks);
      }
      const unnamed = saved.blocks.some((block) => block.id.startsWith("$"));
      const noId = pending.blocks.some(isNew) && waitsRef.current < SAVE_RETRIES;
      if (canWait && (unnamed || noId)) {
        waitsRef.current++;
        timerRef.current = setTimeout(() => flushDraft([], true), SAVE_RETRY_MS);
        return [];
      }
      waitsRef.current = 0;
      pending.dirty = false;
      // Someone deleted the page while it was open here; there is nothing left to save to.
      if (current[pending.pageId]?.type !== "page") return [];
      const ops: CanvasOp[] = [...extra];
      const title = pending.title.trim() || "Untitled page";
      if (title !== saved.title) ops.push({ op: "set", id: pending.pageId, fields: { title } });
      const next = blockOps(pending.pageId, saved.blocks, pending.blocks);
      const unseen = unseenRef.current;
      // Only the change that made a block can use its `$` name. A later change to that block
      // stays unsaved here until main has named it, and is saved then.
      const mainNames = new Set(
        saved.blocks.filter((block) => block.id.startsWith("$")).map((block) => block.id),
      );
      const held = next.ops.some((op) => mainNames.has(op.id));
      if (held) {
        pending.dirty = true;
        timerRef.current = setTimeout(() => flushDraft([], true), SAVE_RETRY_MS);
      }
      // A block someone else deleted in the meantime stays deleted.
      ops.push(
        ...next.ops.filter(
          (op) =>
            !mainNames.has(op.id) &&
            (op.op === "put" || current[op.id] !== undefined || unseen.has(op.id)),
        ),
      );
      if (!ops.length) return [];
      for (const op of ops) if (op.op === "put" && !op.id.startsWith("$")) unseen.add(op.id);
      savedRef.current = {
        pageId: pending.pageId,
        title,
        blocks: held ? withUnnamed(saved.blocks, next.blocks) : next.blocks,
      };
      beforeSaveRef.current = current;
      const all = [...ops, ...cleanupOps(current, ops, copies.imageIds())];
      // A change with a block for main to name shows only once main has answered. Sent on
      // its own, it does not hold back the rest of the save.
      const forMain = all.filter((op) => op.id.startsWith("$"));
      if (forMain.length && forMain.length < all.length) {
        send(
          pending.label,
          all.filter((op) => !op.id.startsWith("$")),
        );
        send(pending.label, forMain);
      } else send(pending.label, all);
      return all;
    },
    [send, newId],
  );

  // Flush before tab close or unmount.
  useEffect(() => onFlush(() => flushDraft()), [onFlush, flushDraft]);
  useEffect(
    () => () => {
      flushDraft();
    },
    [flushDraft],
  );

  // Focus the title field when a brand-new empty page opens so typing starts right away.
  useEffect(() => {
    if (!editable || !shouldFocusTitleRef.current) return;
    shouldFocusTitleRef.current = false;
    titleInputRef.current?.focus();
    titleInputRef.current?.select();
  }, [editable, pageId]);
  // Register popover close hook for the layered Escape cascade.
  useEffect(
    () => onRegisterClosePopovers(() => surfaceRef.current?.closePopovers() ?? false),
    [onRegisterClosePopovers],
  );

  // Sync when switching pages or when the store updates from undo, redo or Card Chat.
  useEffect(() => {
    const stored = pageBlocks(content, pageId);
    const unseen = unseenRef.current;
    for (const id of unseen) if (content[id] !== undefined) unseen.delete(id);
    const read = () => {
      unseen.clear();
      const blocks = draftBlocks(pendingRef.current.blocks, stored);
      savedRef.current = { pageId, title: page.title, blocks: stored };
      pendingRef.current = { pageId, title: page.title, blocks, label: "Edit page", dirty: false };
      setTitleDraft(page.title);
      setBlocksDraft(blocks);
    };
    if (savedRef.current.pageId !== pageId) {
      flushDraft();
      read();
      setPasteError(null);
      return;
    }
    // React can run this for content drawn just before a save, after the save is made.
    if (content === beforeSaveRef.current) return;
    const names = new Map<string, string>();
    for (const [name, id] of mainIdsRef.current) {
      if (content[id] === undefined) continue;
      names.set(name, id);
      mainIdsRef.current.delete(name);
    }
    if (names.size) {
      savedRef.current.blocks = rename(savedRef.current.blocks, names);
      pendingRef.current.blocks = rename(pendingRef.current.blocks, names);
      setBlocksDraft(pendingRef.current.blocks);
    }
    if (refusedRef.current) {
      refusedRef.current = false;
      read();
      return;
    }
    // Unsaved typing wins until it is saved; the next read then shows both.
    if (pendingRef.current.dirty) return;
    // A block this view saved can be missing from `content` for a moment: main has yet to
    // name it, or it was saved together with such a block. That is not someone else's change.
    const saved = savedRef.current.blocks;
    const onItsWay = (block: StoredBlock) => block.id.startsWith("$") || unseen.has(block.id);
    const known = saved.some(onItsWay) ? saved.filter((block) => !onItsWay(block)) : saved;
    if (page.title !== savedRef.current.title || !sameBlocks(stored, known)) read();
  }, [content, pageId, page.title, flushDraft]);

  const scheduleCommit = useCallback(
    (nextTitle: string, nextBlocks: Block[], immediate: boolean, label: string) => {
      setDeleteNotice(null);
      pendingRef.current = { pageId, title: nextTitle, blocks: nextBlocks, label, dirty: true };
      clearTimeout(timerRef.current);
      if (immediate) {
        // The save gives a block without a reserved ID its ID, which changes the blocks. The
        // editor must first be given the blocks it asked for, so that save comes just after.
        if (nextBlocks.some((block) => block.id.startsWith("$")))
          timerRef.current = setTimeout(() => flushDraft([], true), 0);
        else flushDraft([], true);
        return;
      }
      timerRef.current = setTimeout(() => flushDraft([], true), COMMIT_DEBOUNCE_MS);
    },
    [flushDraft, pageId],
  );

  const handleChangeBlocks = useCallback(
    (next: Block[], immediate: boolean, label: string) => {
      setBlocksDraft(next);
      scheduleCommit(pendingRef.current.title, next, immediate, label);
    },
    [scheduleCommit],
  );

  const handleStep = useCallback(
    (direction: "undo" | "redo") => {
      flushDraft();
      step(direction);
    },
    [flushDraft, step],
  );

  // Keyboard shortcuts while page is open: Cmd/Ctrl+\ sidebar toggle, Cmd/Ctrl+Z undo/redo.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key === "\\") {
        event.preventDefault();
        onToggleSidebar();
        return;
      }
      if (!editable) return;
      const key = event.key.toLowerCase();
      if (key === "z") {
        event.preventDefault();
        handleStep(event.shiftKey ? "redo" : "undo");
        return;
      }
      if (key === "y" && !event.shiftKey) {
        event.preventDefault();
        handleStep("redo");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, editable, handleStep, onToggleSidebar]);

  const handlePasteImage = useCallback(
    async (bytes: Uint8Array, mime: CanvasImageMime): Promise<boolean> => {
      if (!editable) return false;
      setPasteError(null);
      if (bytes.byteLength > MAX_CANVAS_BLOB_BYTES) {
        setPasteError("Image exceeds the 16 MiB limit.");
        return false;
      }
      const targetPageId = pageId;
      try {
        const stored = await window.scope.canvasBlobPut({ tabId, cardId, bytes, mime });
        // If the person switched to another page while uploading, do not overwrite the new page.
        if (pendingRef.current.pageId !== targetPageId) return false;
        const imageId = newId();
        blobs.register(stored.blobId, bytes, stored.mime);
        if (!surfaceRef.current?.insertImage(imageId)) return false;
        const imageRecord: ImageRecord = {
          type: "image",
          blobId: stored.blobId,
          mime: stored.mime,
          w: stored.w,
          h: stored.h,
        };
        // The image record, its block and any typing still waiting are saved as one step.
        flushDraft([{ op: "put", id: imageId, value: imageRecord }]);
        return true;
      } catch (error) {
        const raw = error instanceof Error ? error.message : "";
        const cleaned = raw
          .replace(/^Error invoking remote method '[^']+':\s*/i, "")
          .replace(/^(?:ChangeError|Error):\s*/i, "")
          .trim();
        const reason =
          cleaned && !cleaned.includes("scope:")
            ? cleaned
            : "The clipboard image could not be stored.";
        setPasteError(
          `${reason} Copy a PNG, JPEG, WebP, GIF, or AVIF image under 16 MiB and try again.`,
        );
        return false;
      }
    },
    [blobs, cardId, editable, flushDraft, newId, pageId, tabId],
  );

  const handleAddPage = useCallback(
    (parentId?: string) => {
      if (!editable) return;
      flushDraft();
      // A new top-level page goes after the last row the sidebar shows at the top level.
      const lastOrder =
        parentId === undefined
          ? topLevelPages(content).at(-1)?.page.order
          : childrenOf(content, parentId).at(-1)?.[1].order;
      const id = newId();
      const record: PageRecord = {
        type: "page",
        ...(parentId === undefined ? {} : { parentId }),
        order: keyBetween(lastOrder, undefined),
        title: "Untitled page",
      };
      write(parentId === undefined ? "Add page" : "Add subpage", [
        { op: "put", id, value: record },
      ]);
      shouldFocusTitleRef.current = true;
      onSelectPage(id);
    },
    [content, editable, flushDraft, newId, onSelectPage, write],
  );

  const handleDeletePage = useCallback(
    (targetId: string) => {
      if (!editable) return;
      const target = content[targetId];
      if (target?.type !== "page") return;
      const nextId = pageAfterDelete(content, targetId);
      if (nextId === null) return;
      const doomed = new Set([targetId, ...descendantsOf(content, targetId)]);
      // The blocks just saved go with their page. One that main has yet to name is left for
      // the next save to clear away, since only the change that made it can use its `$` name.
      const flushed = flushDraft().filter((op) => !op.id.startsWith("$"));
      const label = doomed.size === 1 ? "Delete page" : "Delete pages";
      const dels = [...doomed].map((id): CanvasOp => ({ op: "del", id }));
      write(label, [...dels, ...cleanupOps(afterOps(content, flushed), dels, copies.imageIds())]);
      const subpages = doomed.size - 1;
      const title = (target as PageRecord).title;
      setDeleteNotice({
        label,
        text:
          subpages === 0
            ? `Deleted ${title}`
            : `Deleted ${title} and ${subpages} ${subpages === 1 ? "subpage" : "subpages"}`,
      });
      onSelectPage(nextId);
    },
    [content, editable, flushDraft, onSelectPage, write],
  );

  const handleMovePage = useCallback(
    (sourceId: string, targetId: string, position: SidebarDropPosition) => {
      if (!editable) return;
      const targetRec = content[targetId];
      if (targetRec?.type !== "page") return;
      const targetPage = targetRec as PageRecord;

      let nextParentId: string | null;
      let nextOrder: string;

      if (position === "inside") {
        nextParentId = targetId;
        const kids = childrenOf(content, targetId).filter(([id]) => id !== sourceId);
        nextOrder = keyBetween(kids.at(-1)?.[1].order, undefined);
      } else {
        nextParentId = targetPage.parentId ?? null;
        const siblings = childrenOf(content, targetPage.parentId).filter(([id]) => id !== sourceId);
        const targetIdx = siblings.findIndex(([id]) => id === targetId);
        const before =
          position === "before" ? siblings[targetIdx - 1]?.[1].order : targetPage.order;
        const after = position === "before" ? targetPage.order : siblings[targetIdx + 1]?.[1].order;
        nextOrder = keyBetween(before, after);
      }

      flushDraft();
      write("Move page", [
        {
          op: "set",
          id: sourceId,
          fields: { parentId: nextParentId, order: nextOrder },
        },
      ]);
    },
    [content, editable, flushDraft, write],
  );

  // On the first render after another page opens, the drafts still hold the page before it.
  const drafted = pendingRef.current.pageId === pageId;
  const shownTitle = drafted ? titleDraft : page.title;
  const shownBlocks = useMemo(
    () => (drafted ? blocksDraft : draftBlocks([], pageBlocks(content, pageId))),
    [drafted, blocksDraft, content, pageId],
  );

  return (
    <div className="nb-page-shell">
      <NotebookPageHeader
        sidebarHidden={sidebarHidden}
        editable={editable}
        history={history}
        format={format}
        onBackToTree={() => {
          flushDraft();
          onBackToTree();
        }}
        onToggleSidebar={onToggleSidebar}
        onToggleMark={(mark) => surfaceRef.current?.toggleMark(mark)}
        onSetBlock={(kind) => surfaceRef.current?.setBlock(kind)}
        onOpenLink={() => surfaceRef.current?.openLinkPopover()}
        onStep={handleStep}
      />

      <div className="nb-page-body">
        {!sidebarHidden && (
          <NotebookSidebar
            content={content}
            openPageId={pageId}
            editable={editable}
            draggingPageId={draggingPageId}
            onSelectPage={(nextId) => {
              flushDraft();
              onSelectPage(nextId);
            }}
            onAddPage={handleAddPage}
            onDeletePage={handleDeletePage}
            onMovePage={handleMovePage}
            onStartDragPage={setDraggingPageId}
            onEndDragPage={() => setDraggingPageId(null)}
          />
        )}

        <main className="nb-doc-bench" aria-label="Page document">
          <div className="nb-doc-sheet fm-paper fm-light">
            {/* Undo here must undo the delete, so the notice goes once another change is on top. */}
            {deleteNotice && history?.undoLabel === deleteNotice.label && (
              <div className="fm-notice nb-sheet-notice" role="status">
                <span>{deleteNotice.text}</span>
                <Button
                  size="xs"
                  onClick={() => {
                    setDeleteNotice(null);
                    handleStep("undo");
                  }}
                >
                  Undo
                </Button>
              </div>
            )}
            {pasteError && (
              <div className="fm-notice fm-notice--failure nb-sheet-notice" role="alert">
                <span>{pasteError}</span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Dismiss image error"
                  onClick={() => setPasteError(null)}
                >
                  <X />
                </Button>
              </div>
            )}
            <input
              ref={titleInputRef}
              type="text"
              className="nb-page-title-input"
              aria-label="Page title"
              placeholder="Untitled page"
              maxLength={MAX_PAGE_TITLE}
              value={shownTitle}
              readOnly={!editable}
              onChange={(event) => {
                const nextTitle = event.target.value;
                setTitleDraft(nextTitle);
                scheduleCommit(nextTitle, pendingRef.current.blocks, false, "Rename page");
              }}
              onBlur={() => flushDraft()}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  flushDraft();
                  surfaceRef.current?.focusStart();
                }
              }}
            />

            <NotebookEditorSurface
              // Menus, typing marks and the remembered caret belong to one page.
              key={pageId}
              ref={surfaceRef}
              blocks={shownBlocks}
              content={content}
              blobUrls={blobs.urls}
              editable={editable}
              draggingPageId={draggingPageId}
              copies={copies}
              onChange={handleChangeBlocks}
              newId={newId}
              onPasteImage={handlePasteImage}
              onFormatChange={setFormat}
              onNavigatePage={(targetId) => {
                flushDraft();
                onSelectPage(targetId);
              }}
              onOpenLightbox={onOpenLightbox}
              onEndDragPage={() => setDraggingPageId(null)}
              onStep={handleStep}
            />
          </div>
        </main>
      </div>
    </div>
  );
}
