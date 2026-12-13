import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import {
  MAX_CANVAS_BLOB_BYTES,
  type CanvasHistoryState,
  type CanvasImageMime,
  type CanvasOp,
  type CardContent,
} from "../../contract.ts";
import { keyBetween } from "../../order.ts";
import {
  childrenOf,
  descendantsOf,
  MAX_PAGE_TITLE,
  pagesOf,
  type ImageRecord,
  type PageRecord,
} from "./contract.ts";
import { extractImageIds, parseMarkdown, serializeMarkdown, type Doc } from "./doc.ts";
import type { ActiveFormatState } from "./editor/commands.ts";
import { flattenedTree } from "./layout.ts";
import { NotebookEditorSurface, type NotebookEditorHandle } from "./editor/surface.tsx";
import type { BlobUrlRegistry } from "./blob-cache.ts";
import type { LightboxImage } from "./lightbox.tsx";
import { NotebookPageHeader } from "./page-header.tsx";
import { NotebookSidebar, type SidebarDropPosition } from "./sidebar.tsx";

const COMMIT_DEBOUNCE_MS = 600;
const DELETE_NOTICE_MS = 6000;

const DEFAULT_FORMAT: ActiveFormatState = {
  bold: false,
  italic: false,
  code: false,
  href: null,
  blockType: "paragraph",
  headingLevel: null,
};

/** The rows the sidebar shows at the top level, which include a page whose parent is gone. */
function topLevelPages(content: CardContent) {
  return flattenedTree(content).filter((row) => row.depth === 0);
}

/** Deletes for the image records that none of these page bodies use. */
function unusedImageOps(content: CardContent, bodies: readonly string[]): CanvasOp[] {
  const used = new Set(bodies.flatMap((body) => extractImageIds(parseMarkdown(body))));
  return Object.entries(content)
    .filter(([id, record]) => record.type === "image" && !used.has(id))
    .map(([id]) => ({ op: "del", id }));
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
  write: (label: string, ops: CanvasOp[]) => void;
  step: (direction: "undo" | "redo") => void;
  newId: () => string;
  onFlush: (flush: () => void) => () => void;
  onRegisterClosePopovers: (close: () => boolean) => () => void;
}) {
  const surfaceRef = useRef<NotebookEditorHandle>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const shouldFocusTitleRef = useRef(page.title === "Untitled page" && page.body === "");

  const [titleDraft, setTitleDraft] = useState(page.title);
  const [docDraft, setDocDraft] = useState<Doc>(() => parseMarkdown(page.body));
  const docDraftRef = useRef<Doc>(docDraft);
  docDraftRef.current = docDraft;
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

  // Track last committed values so external changes (undo/redo/agent edits) resync cleanly.
  const committedRef = useRef({ pageId, title: page.title, body: page.body });
  const pendingRef = useRef<{
    pageId: string;
    title: string;
    body: string;
    label: string;
    dirty: boolean;
  }>({
    pageId,
    title: page.title,
    body: page.body,
    label: "Edit page",
    dirty: false,
  });
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const orphanedImageOps = useCallback((updatedPageId: string, updatedBody: string): CanvasOp[] => {
    const current = contentRef.current;
    return unusedImageOps(
      current,
      pagesOf(current).map(([id, record]) => (id === updatedPageId ? updatedBody : record.body)),
    );
  }, []);

  const flushDraft = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
    const pending = pendingRef.current;
    if (!pending.dirty) return;
    pending.dirty = false;
    const fields: Record<string, string> = {};
    const trimmedTitle = pending.title.trim() || "Untitled page";
    if (trimmedTitle !== committedRef.current.title) fields.title = trimmedTitle;
    if (pending.body !== committedRef.current.body) fields.body = pending.body;
    if (!Object.keys(fields).length) return;
    committedRef.current = {
      pageId: pending.pageId,
      title: trimmedTitle,
      body: pending.body,
    };
    const ops: CanvasOp[] = [{ op: "set", id: pending.pageId, fields }];
    if (fields.body !== undefined) {
      ops.push(...orphanedImageOps(pending.pageId, pending.body));
    }
    write(pending.label, ops);
  }, [orphanedImageOps, write]);

  // Flush before tab close or unmount.
  useEffect(() => onFlush(flushDraft), [onFlush, flushDraft]);
  useEffect(() => () => flushDraft(), [flushDraft]);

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

  // Sync when switching pages or when store updates from undo/redo/Card Chat.
  useEffect(() => {
    if (committedRef.current.pageId !== pageId) {
      flushDraft();
      committedRef.current = { pageId, title: page.title, body: page.body };
      pendingRef.current = {
        pageId,
        title: page.title,
        body: page.body,
        label: "Edit page",
        dirty: false,
      };
      setTitleDraft(page.title);
      setDocDraft(parseMarkdown(page.body));
      setPasteError(null);
      return;
    }
    if (!pendingRef.current.dirty) {
      if (page.title !== committedRef.current.title || page.body !== committedRef.current.body) {
        committedRef.current = { pageId, title: page.title, body: page.body };
        pendingRef.current = {
          pageId,
          title: page.title,
          body: page.body,
          label: "Edit page",
          dirty: false,
        };
        setTitleDraft(page.title);
        setDocDraft(parseMarkdown(page.body));
      }
    }
  }, [pageId, page.title, page.body, flushDraft]);

  const scheduleCommit = useCallback(
    (nextTitle: string, nextBody: string, immediate: boolean, label: string) => {
      setDeleteNotice(null);
      pendingRef.current = {
        pageId,
        title: nextTitle,
        body: nextBody,
        label,
        dirty: true,
      };
      if (immediate) {
        flushDraft();
        return;
      }
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(flushDraft, COMMIT_DEBOUNCE_MS);
    },
    [flushDraft, pageId],
  );

  const handleChangeDoc = useCallback(
    (nextDoc: Doc, immediate: boolean, label: string) => {
      docDraftRef.current = nextDoc;
      setDocDraft(nextDoc);
      const nextBody = serializeMarkdown(nextDoc);
      scheduleCommit(pendingRef.current.title, nextBody, immediate, label);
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
        const nextDoc = surfaceRef.current?.insertImage(imageId);
        if (!nextDoc) return false;
        blobs.register(stored.blobId, bytes, stored.mime);
        const nextBody = serializeMarkdown(nextDoc);
        // Cancel any pending text debounce and commit image record + updated page body atomically.
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
        pendingRef.current.dirty = false;
        const trimmedTitle = pendingRef.current.title.trim() || "Untitled page";
        committedRef.current = { pageId: targetPageId, title: trimmedTitle, body: nextBody };
        docDraftRef.current = nextDoc;
        setDocDraft(nextDoc);
        const imageRecord: ImageRecord = {
          type: "image",
          blobId: stored.blobId,
          mime: stored.mime,
          w: stored.w,
          h: stored.h,
        };
        const fields: Record<string, string> = { body: nextBody };
        if (trimmedTitle !== page.title) fields.title = trimmedTitle;
        write("Paste image", [
          { op: "put", id: imageId, value: imageRecord },
          { op: "set", id: targetPageId, fields },
        ]);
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
    [blobs, cardId, editable, newId, page.title, pageId, tabId, write],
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
        body: "",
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
      const doomed = new Set([targetId, ...descendantsOf(content, targetId)]);
      const kept = pagesOf(content).filter(([id]) => !doomed.has(id));
      if (!kept.length) return;
      flushDraft();
      // The parent opens next; for a top-level page, the top-level page listed before it.
      const parentId = (target as PageRecord).parentId;
      const topLevel = topLevelPages(content).map((row) => row.id);
      const nextId =
        parentId !== undefined && content[parentId]?.type === "page"
          ? parentId
          : (topLevel[topLevel.indexOf(targetId) - 1] ??
            topLevel.find((id) => id !== targetId) ??
            kept[0]![0]);
      const label = doomed.size === 1 ? "Delete page" : "Delete pages";
      write(label, [
        ...[...doomed].map((id): CanvasOp => ({ op: "del", id })),
        ...unusedImageOps(
          content,
          kept.map(([, record]) => record.body),
        ),
      ]);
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
              value={titleDraft}
              readOnly={!editable}
              onChange={(event) => {
                const nextTitle = event.target.value;
                setTitleDraft(nextTitle);
                scheduleCommit(nextTitle, pendingRef.current.body, false, "Rename page");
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
              doc={docDraft}
              content={content}
              blobUrls={blobs.urls}
              editable={editable}
              draggingPageId={draggingPageId}
              onChangeDoc={handleChangeDoc}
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
