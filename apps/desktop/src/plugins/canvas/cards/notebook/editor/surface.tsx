import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { Maximize2, Trash2 } from "lucide-react";
import { Button } from "../../../../../renderer/components/ui/button.tsx";
import type { CanvasImageMime, CardContent } from "../../../contract.ts";
import type { ImageRecord, PageRecord } from "../contract.ts";
import { serializeInlines, type Block, type Doc, type Inline } from "../doc.ts";
import type { LightboxImage } from "../lightbox.tsx";
import {
  activeFormatAt,
  applyMarkdownInputRule,
  backspaceAtBlockStart,
  getInlinesAt,
  inlineLength,
  insertBlocksAt,
  insertImageBlockAt,
  insertPageLinkAt,
  removeBlockAt,
  setBlockKind,
  setInlineLink,
  setInlinesAt,
  sliceInlines,
  spliceInlines,
  splitBlockAt,
  toggleInlineMark,
  updateCodeBlockAt,
  updateImageCaptionAt,
  type ActiveFormatState,
  type BlockAddress,
  type BlockTargetKind,
  type DocPoint,
  type DocRange,
} from "./commands.ts";
import {
  domToInlines,
  pointToBlockOffset,
  readBlockSelection,
  renderInlinesToDom,
  restoreBlockSelection,
} from "./dom.ts";
import {
  NotebookBubbleMenu,
  NotebookLinkPopover,
  NotebookSlashMenu,
  filterSlashItems,
} from "./menus.tsx";
import {
  extractClipboardImages,
  sanitizeHtmlToBlocks,
  sanitizePlainTextToBlocks,
} from "./paste.ts";

export const NOTEBOOK_PAGE_DRAG_MIME = "application/x-scope-notebook-page";

export type NotebookEditorHandle = {
  toggleMark: (mark: "bold" | "italic" | "code") => void;
  setBlock: (kind: BlockTargetKind) => void;
  openLinkPopover: () => void;
  closePopovers: () => boolean;
  focusStart: () => void;
};

type SlashState = {
  addr: BlockAddress;
  slashOffset: number;
  query: string;
  activeIndex: number;
  rect: { left: number; top: number };
};

type DropTarget = {
  point: DocPoint;
  caret: { left: number; top: number; height: number };
};

function blockKey(addr: BlockAddress): string {
  return addr.itemIndex === undefined
    ? `${addr.blockIndex}`
    : `${addr.blockIndex}:${addr.itemIndex}`;
}

function EditableInlineBlock({
  tag,
  className,
  placeholder,
  inlines,
  editable,
  addr,
  resolvePageTitle,
  registerEl,
  onInlinesChange,
  onKeyDown,
  onPaste,
  onFocusAddr,
  onNavigatePage,
}: {
  tag: "p" | "h1" | "h2" | "h3" | "blockquote" | "li";
  className: string;
  placeholder?: string;
  inlines: readonly Inline[];
  editable: boolean;
  addr: BlockAddress;
  resolvePageTitle: (pageId: string) => { title: string; missing: boolean };
  registerEl: (key: string, el: HTMLElement | null) => void;
  onInlinesChange: (addr: BlockAddress, next: Inline[], el: HTMLElement) => void;
  onKeyDown: (addr: BlockAddress, event: KeyboardEvent<HTMLElement>) => void;
  onPaste: (addr: BlockAddress, event: ClipboardEvent<HTMLElement>) => void;
  onFocusAddr: (addr: BlockAddress) => void;
  onNavigatePage: (pageId: string) => void;
}) {
  const elRef = useRef<HTMLElement | null>(null);
  const composingRef = useRef(false);
  const key = blockKey(addr);

  // Include resolved page titles in the sync signature so renaming a linked page refreshes chips immediately.
  const signature = useMemo(() => {
    const base = serializeInlines(inlines);
    const titles = inlines
      .filter((n): n is Extract<Inline, { type: "pageLink" }> => n.type === "pageLink")
      .map((n) => `${n.pageId}:${resolvePageTitle(n.pageId).title}`)
      .join("|");
    return `${base}::${titles}`;
  }, [inlines, resolvePageTitle]);

  const lastSignatureRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el || composingRef.current) return;
    if (lastSignatureRef.current === signature) return;
    const saved = readBlockSelection(el);
    renderInlinesToDom(el, inlines, resolvePageTitle);
    lastSignatureRef.current = signature;
    if (saved) {
      const max = inlineLength(inlines);
      restoreBlockSelection(el, Math.min(saved.start, max), Math.min(saved.end, max));
    }
  }, [signature, inlines, resolvePageTitle]);

  const setRef = useCallback(
    (node: HTMLElement | null) => {
      elRef.current = node;
      registerEl(key, node);
    },
    [key, registerEl],
  );

  const commitFromDom = (el: HTMLElement) => {
    const next = domToInlines(el);
    const nextTitles = next
      .filter((n): n is Extract<Inline, { type: "pageLink" }> => n.type === "pageLink")
      .map((n) => `${n.pageId}:${resolvePageTitle(n.pageId).title}`)
      .join("|");
    lastSignatureRef.current = `${serializeInlines(next)}::${nextTitles}`;
    onInlinesChange(addr, next, el);
  };

  const Tag = tag;
  const isEmpty = inlines.length === 0;

  return (
    <Tag
      ref={setRef as never}
      className={className}
      contentEditable={editable}
      suppressContentEditableWarning
      data-nb-editable="true"
      data-block-index={addr.blockIndex}
      data-item-index={addr.itemIndex}
      data-empty={isEmpty ? "true" : undefined}
      data-placeholder={placeholder}
      onFocus={() => onFocusAddr(addr)}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={(event) => {
        composingRef.current = false;
        commitFromDom(event.currentTarget);
      }}
      onInput={(event) => {
        if (composingRef.current) return;
        commitFromDom(event.currentTarget);
      }}
      onKeyDown={(event) => onKeyDown(addr, event)}
      onPaste={(event) => onPaste(addr, event)}
      onClick={(event) => {
        const target = event.target as HTMLElement | null;
        const chip = target?.closest<HTMLElement>("[data-page-link]");
        if (chip && chip.dataset.pageLink && chip.dataset.missing !== "true") {
          event.preventDefault();
          event.stopPropagation();
          onNavigatePage(chip.dataset.pageLink);
          return;
        }
        const link = target?.closest<HTMLAnchorElement>("a.nb-ext-link");
        if (link?.href) {
          event.preventDefault();
          event.stopPropagation();
          void window.scope?.canvasOpenLink?.(link.href).catch(() => {});
        }
      }}
    />
  );
}

/**
 * Controlled zero-dependency rich text surface for an open Notebook page.
 * Supports formatting marks, block conversions, live Markdown input rules,
 * bubble menu, slash menu, inline clipboard image paste, and drag-from-sidebar page linking.
 */
export const NotebookEditorSurface = forwardRef<
  NotebookEditorHandle,
  {
    doc: Doc;
    content: CardContent;
    blobUrls: Record<string, string>;
    editable: boolean;
    draggingPageId: string | null;
    onChangeDoc: (next: Doc, immediate: boolean, label: string) => void;
    onPasteImage: (
      point: DocPoint,
      bytes: Uint8Array,
      mime: CanvasImageMime,
    ) => Promise<DocPoint | null>;
    onFormatChange: (format: ActiveFormatState) => void;
    onNavigatePage: (pageId: string) => void;
    onOpenLightbox: (img: LightboxImage) => void;
    onEndDragPage: () => void;
  }
>(function NotebookEditorSurface(
  {
    doc,
    content,
    blobUrls,
    editable,
    draggingPageId,
    onChangeDoc,
    onPasteImage,
    onFormatChange,
    onNavigatePage,
    onOpenLightbox,
    onEndDragPage,
  },
  ref,
) {
  const rootRef = useRef<HTMLDivElement>(null);
  const blockElsRef = useRef<Map<string, HTMLElement>>(new Map());
  const docRef = useRef(doc);
  docRef.current = doc;

  const [activeRange, setActiveRange] = useState<DocRange | null>(null);
  const activeRangeRef = useRef<DocRange | null>(null);
  activeRangeRef.current = activeRange;

  const [bubbleRect, setBubbleRect] = useState<{ left: number; top: number } | null>(null);
  const [slash, setSlash] = useState<SlashState | null>(null);
  const [linkPopover, setLinkPopover] = useState<{
    rect: { left: number; top: number };
    range: DocRange;
    initialHref: string;
  } | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);

  const pendingFocusRef = useRef<DocPoint | null>(null);

  const registerEl = useCallback((key: string, el: HTMLElement | null) => {
    if (el) blockElsRef.current.set(key, el);
    else blockElsRef.current.delete(key);
  }, []);

  const resolvePageTitle = useCallback(
    (pageId: string) => {
      const rec = content[pageId];
      if (rec?.type === "page") return { title: (rec as PageRecord).title, missing: false };
      return { title: "Missing page", missing: true };
    },
    [content],
  );

  // Focus and restore logical caret after structural block updates (Enter, Backspace, Slash, Drop).
  useLayoutEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    pendingFocusRef.current = null;
    const el = blockElsRef.current.get(blockKey(target));
    if (!el) return;
    el.focus();
    if (el.tagName === "TEXTAREA") {
      const ta = el as HTMLTextAreaElement;
      const pos = Math.min(target.offset, ta.value.length);
      ta.setSelectionRange(pos, pos);
    } else {
      restoreBlockSelection(el, target.offset, target.offset);
    }
    const nextRange: DocRange = {
      blockIndex: target.blockIndex,
      ...(target.itemIndex !== undefined ? { itemIndex: target.itemIndex } : {}),
      start: target.offset,
      end: target.offset,
    };
    activeRangeRef.current = nextRange;
    setActiveRange(nextRange);
    onFormatChange(activeFormatAt(docRef.current, nextRange));
  }, [doc, onFormatChange]);

  const computeRelativeRect = useCallback(
    (clientRect: { left: number; top: number; width?: number }) => {
      const root = rootRef.current;
      if (!root) return { left: 16, top: 16 };
      const box = root.getBoundingClientRect();
      const left = Math.max(8, Math.min(box.width - 220, clientRect.left - box.left));
      const top = Math.max(8, clientRect.top - box.top);
      return { left, top };
    },
    [],
  );

  const syncSelectionState = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const sel = root.ownerDocument.getSelection();
    if (!sel || sel.rangeCount === 0) {
      setBubbleRect(null);
      return;
    }
    const domRange = sel.getRangeAt(0);
    const startEl = (
      domRange.startContainer.nodeType === 1
        ? (domRange.startContainer as HTMLElement)
        : domRange.startContainer.parentElement
    )?.closest<HTMLElement>("[data-nb-editable='true']");
    if (!startEl || !root.contains(startEl)) {
      setBubbleRect(null);
      return;
    }
    const blockIndex = Number(startEl.dataset.blockIndex);
    const itemIndex =
      startEl.dataset.itemIndex !== undefined ? Number(startEl.dataset.itemIndex) : undefined;
    const blockSel = readBlockSelection(startEl);
    if (!blockSel) {
      setBubbleRect(null);
      return;
    }
    const nextRange: DocRange = {
      blockIndex,
      ...(itemIndex !== undefined ? { itemIndex } : {}),
      start: blockSel.start,
      end: blockSel.end,
    };
    activeRangeRef.current = nextRange;
    setActiveRange(nextRange);
    onFormatChange(activeFormatAt(docRef.current, nextRange));

    if (editable && blockSel.end > blockSel.start && !linkPopover) {
      const rect = domRange.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        const rel = computeRelativeRect({
          left: rect.left + rect.width / 2 - 104,
          top: rect.top - 42,
        });
        setBubbleRect(rel);
      }
    } else {
      setBubbleRect(null);
    }
  }, [computeRelativeRect, editable, linkPopover, onFormatChange]);

  useEffect(() => {
    const onSelectionChange = () => syncSelectionState();
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [syncSelectionState]);

  const currentRangeOrFallback = useCallback((): DocRange => {
    if (activeRangeRef.current) return activeRangeRef.current;
    const idx = Math.max(0, docRef.current.blocks.length - 1);
    const inlines = getInlinesAt(docRef.current, { blockIndex: idx });
    const end = inlines ? inlineLength(inlines) : 0;
    return { blockIndex: idx, start: end, end };
  }, []);

  const applyMark = useCallback(
    (mark: "bold" | "italic" | "code") => {
      if (!editable) return;
      const range = activeRangeRef.current;
      if (!range || range.start === range.end) return;
      const { doc: nextDoc, range: nextRange } = toggleInlineMark(docRef.current, range, mark);
      onChangeDoc(nextDoc, true, `Format ${mark}`);
      const el = blockElsRef.current.get(blockKey(nextRange));
      if (el) {
        requestAnimationFrame(() => {
          restoreBlockSelection(el, nextRange.start, nextRange.end);
          onFormatChange(activeFormatAt(nextDoc, nextRange));
        });
      }
    },
    [editable, onChangeDoc, onFormatChange],
  );

  const applyBlock = useCallback(
    (kind: BlockTargetKind) => {
      if (!editable) return;
      const range = currentRangeOrFallback();
      const { doc: nextDoc, point } = setBlockKind(docRef.current, range, kind);
      setSlash(null);
      setBubbleRect(null);
      pendingFocusRef.current = point;
      onChangeDoc(nextDoc, true, "Format block");
    },
    [currentRangeOrFallback, editable, onChangeDoc],
  );

  const openLinkPopover = useCallback(() => {
    if (!editable) return;
    const range = currentRangeOrFallback();
    const el = blockElsRef.current.get(blockKey(range));
    const rect = el ? el.getBoundingClientRect() : { left: 100, top: 100, width: 0 };
    const format = activeFormatAt(docRef.current, range);
    setBubbleRect(null);
    setSlash(null);
    setLinkPopover({
      rect: computeRelativeRect({ left: rect.left, top: rect.top + 32 }),
      range,
      initialHref: format.href ?? "",
    });
  }, [computeRelativeRect, currentRangeOrFallback, editable]);

  useImperativeHandle(
    ref,
    () => ({
      toggleMark: applyMark,
      setBlock: applyBlock,
      openLinkPopover,
      closePopovers: () => {
        if (linkPopover) {
          setLinkPopover(null);
          return true;
        }
        if (slash) {
          setSlash(null);
          return true;
        }
        if (bubbleRect) {
          setBubbleRect(null);
          return true;
        }
        return false;
      },
      focusStart: () => {
        const el = blockElsRef.current.get("0");
        if (el) {
          el.focus();
          restoreBlockSelection(el, 0, 0);
        }
      },
    }),
    [applyBlock, applyMark, bubbleRect, linkPopover, openLinkPopover, slash],
  );

  const applySlashCommand = useCallback(
    (kind: BlockTargetKind) => {
      if (!slash) return;
      const inlines = getInlinesAt(docRef.current, slash.addr) ?? [];
      // Remove only the exact `/query` slice so existing text before/after stays intact.
      const cleaned = spliceInlines(
        inlines,
        slash.slashOffset,
        slash.slashOffset + 1 + slash.query.length,
        [],
      );
      const cleanedDoc = setInlinesAt(docRef.current, slash.addr, cleaned);
      const { doc: nextDoc, point } = setBlockKind(cleanedDoc, slash.addr, kind);
      setSlash(null);
      pendingFocusRef.current = point;
      onChangeDoc(nextDoc, true, "Insert block");
    },
    [onChangeDoc, slash],
  );

  const handleInlinesChange = useCallback(
    (addr: BlockAddress, nextInlines: Inline[], el: HTMLElement) => {
      let nextDoc = setInlinesAt(docRef.current, addr, nextInlines);

      // Check live Markdown input rules (# , - , 1. , > , ---, ``` ).
      const ruleHit = applyMarkdownInputRule(nextDoc, addr);
      if (ruleHit) {
        setSlash(null);
        pendingFocusRef.current = ruleHit.point;
        onChangeDoc(ruleHit.doc, true, "Format block");
        return;
      }

      // Check `/` slash command trigger using exact logical offsets (1 unit per pageLink).
      const sel = readBlockSelection(el);
      const caret = sel?.end ?? inlineLength(nextInlines);
      const beforeInlines = sliceInlines(nextInlines, 0, caret);
      const beforeCaret = beforeInlines
        .map((n) => (n.type === "text" ? n.text : "\uFFFC"))
        .join("");
      const slashMatch = /(?:^|\s)\/([A-Za-z0-9]*)$/.exec(beforeCaret);
      if (slashMatch) {
        const rect = el.getBoundingClientRect();
        setSlash({
          addr,
          slashOffset: caret - slashMatch[1]!.length - 1,
          query: slashMatch[1]!,
          activeIndex: 0,
          rect: computeRelativeRect({ left: rect.left, top: rect.bottom + 4 }),
        });
      } else if (slash) {
        setSlash(null);
      }

      onChangeDoc(nextDoc, false, "Edit page");
    },
    [computeRelativeRect, onChangeDoc, slash],
  );

  const handleBlockKeyDown = useCallback(
    (addr: BlockAddress, event: KeyboardEvent<HTMLElement>) => {
      if (!editable) return;
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;

      // Handle Slash menu navigation first.
      if (slash) {
        const items = filterSlashItems(slash.query);
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setSlash((prev) =>
            prev
              ? { ...prev, activeIndex: items.length ? (prev.activeIndex + 1) % items.length : 0 }
              : null,
          );
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setSlash((prev) =>
            prev
              ? {
                  ...prev,
                  activeIndex: items.length
                    ? (prev.activeIndex - 1 + items.length) % items.length
                    : 0,
                }
              : null,
          );
          return;
        }
        if (event.key === "Enter" && items.length > 0) {
          event.preventDefault();
          const chosen = items[Math.min(slash.activeIndex, items.length - 1)]!;
          applySlashCommand(chosen.id);
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setSlash(null);
          return;
        }
      }

      // Inline formatting keyboard shortcuts.
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        const k = event.key.toLowerCase();
        if (k === "b") {
          event.preventDefault();
          applyMark("bold");
          return;
        }
        if (k === "i") {
          event.preventDefault();
          applyMark("italic");
          return;
        }
        if (k === "e") {
          event.preventDefault();
          applyMark("code");
          return;
        }
        if (k === "k") {
          event.preventDefault();
          openLinkPopover();
          return;
        }
      }

      const el = event.currentTarget;
      const sel = readBlockSelection(el) ?? { start: 0, end: 0 };
      const range: DocRange = { ...addr, start: sel.start, end: sel.end };

      if (event.key === "Enter") {
        event.preventDefault();
        const { doc: nextDoc, point } = splitBlockAt(docRef.current, range);
        pendingFocusRef.current = point;
        onChangeDoc(nextDoc, true, "Edit page");
        return;
      }

      if (event.key === "Backspace" && sel.start === 0 && sel.end === 0) {
        event.preventDefault();
        const { doc: nextDoc, point } = backspaceAtBlockStart(docRef.current, addr);
        pendingFocusRef.current = point;
        onChangeDoc(nextDoc, true, "Edit page");
        return;
      }

      // Up/Down movement across blocks at start/end.
      if (event.key === "ArrowUp" && sel.start === 0 && sel.end === 0 && addr.blockIndex > 0) {
        event.preventDefault();
        const prevIdx = addr.blockIndex - 1;
        const prevBlock = docRef.current.blocks[prevIdx];
        const prevItem =
          prevBlock && (prevBlock.type === "bulletList" || prevBlock.type === "orderedList")
            ? prevBlock.items.length - 1
            : undefined;
        const prevInlines = getInlinesAt(docRef.current, {
          blockIndex: prevIdx,
          itemIndex: prevItem,
        });
        const targetKey = blockKey({ blockIndex: prevIdx, itemIndex: prevItem });
        const targetEl = blockElsRef.current.get(targetKey);
        if (targetEl) {
          targetEl.focus();
          const len = prevInlines ? inlineLength(prevInlines) : 0;
          if (targetEl.tagName !== "TEXTAREA") restoreBlockSelection(targetEl, len, len);
        }
      }
    },
    [applyMark, applySlashCommand, editable, onChangeDoc, openLinkPopover, slash],
  );

  const handleBlockPaste = useCallback(
    (addr: BlockAddress, event: ClipboardEvent<HTMLElement>) => {
      if (!editable) return;
      const el = event.currentTarget;
      const sel = readBlockSelection(el) ?? { start: 0, end: 0 };

      // 1. Clipboard images paste inline right at the caret when no plain text accompanies them
      // (so copying cells from spreadsheets/Word pastes text rather than a bitmap snapshot).
      const imageFiles = extractClipboardImages(event.clipboardData);
      const plainText = event.clipboardData.getData("text/plain");
      if (imageFiles.length > 0 && !plainText) {
        event.preventDefault();
        let point: DocPoint = { ...addr, offset: sel.start };
        void (async () => {
          for (const file of imageFiles) {
            const buffer = await file.arrayBuffer();
            const nextPoint = await onPasteImage(
              point,
              new Uint8Array(buffer),
              file.type as CanvasImageMime,
            );
            if (!nextPoint) break;
            point = nextPoint;
          }
        })();
        return;
      }

      // 2. Sanitized HTML or plain text paste strips all foreign styles.
      const html = event.clipboardData.getData("text/html");
      if (!html && !plainText) return;
      event.preventDefault();
      const blocks = html ? sanitizeHtmlToBlocks(html) : sanitizePlainTextToBlocks(plainText);
      if (!blocks.length) return;
      const { doc: nextDoc, point } = insertBlocksAt(
        docRef.current,
        { ...addr, start: sel.start, end: sel.end },
        blocks,
      );
      pendingFocusRef.current = point;
      onChangeDoc(nextDoc, true, "Paste text");
    },
    [editable, onChangeDoc, onPasteImage],
  );

  // Drag-from-sidebar page linking over the document sheet.
  const resolveDropAtPointer = useCallback(
    (clientX: number, clientY: number): DropTarget | null => {
      const root = rootRef.current;
      if (!root) return null;
      const rootBox = root.getBoundingClientRect();
      const hitEl = (
        document.elementFromPoint(clientX, clientY) as HTMLElement | null
      )?.closest<HTMLElement>("[data-nb-editable='true']");
      let targetEl = hitEl && root.contains(hitEl) ? hitEl : null;

      if (!targetEl) {
        // Pick nearest editable block vertically.
        let bestDist = Infinity;
        for (const el of blockElsRef.current.values()) {
          if (el.dataset.nbEditable !== "true") continue;
          const box = el.getBoundingClientRect();
          const dist =
            clientY < box.top ? box.top - clientY : clientY > box.bottom ? clientY - box.bottom : 0;
          if (dist < bestDist) {
            bestDist = dist;
            targetEl = el;
          }
        }
      }

      if (!targetEl) return null;
      const blockIndex = Number(targetEl.dataset.blockIndex);
      const itemIndex =
        targetEl.dataset.itemIndex !== undefined ? Number(targetEl.dataset.itemIndex) : undefined;
      const { offset, rect } = pointToBlockOffset(targetEl, clientX, clientY);
      return {
        point: { blockIndex, ...(itemIndex !== undefined ? { itemIndex } : {}), offset },
        caret: {
          left: Math.max(0, rect.x - rootBox.left),
          top: Math.max(0, rect.y - rootBox.top),
          height: rect.height,
        },
      };
    },
    [],
  );

  const isSidebarPageDrag = (event: DragEvent) =>
    Boolean(draggingPageId) ||
    Array.from(event.dataTransfer?.types ?? []).includes(NOTEBOOK_PAGE_DRAG_MIME);

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!editable || !isSidebarPageDrag(event)) return;
    event.dataTransfer.dropEffect = "link";
    const resolved = resolveDropAtPointer(event.clientX, event.clientY);
    setDropTarget(resolved);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!editable || !isSidebarPageDrag(event)) return;
    const droppedId = event.dataTransfer.getData(NOTEBOOK_PAGE_DRAG_MIME) || draggingPageId || "";
    const resolved = resolveDropAtPointer(event.clientX, event.clientY) ?? dropTarget;
    setDropTarget(null);
    onEndDragPage();
    if (!droppedId || content[droppedId]?.type !== "page") return;
    const point: DocPoint = resolved?.point ?? {
      blockIndex: Math.max(0, docRef.current.blocks.length - 1),
      offset: 0,
    };
    const { doc: nextDoc, point: nextPoint } = insertPageLinkAt(docRef.current, point, droppedId);
    pendingFocusRef.current = nextPoint;
    onChangeDoc(nextDoc, true, "Insert page link");
  };

  const currentFormat = useMemo(() => activeFormatAt(doc, activeRange), [doc, activeRange]);

  const draggedPageTitle =
    draggingPageId && content[draggingPageId]?.type === "page"
      ? (content[draggingPageId] as PageRecord).title
      : "Page";

  const renderDocBlock = (block: Block, index: number) => {
    switch (block.type) {
      case "paragraph":
        return (
          <EditableInlineBlock
            key={`p-${index}`}
            tag="p"
            className="nb-p nb-block"
            placeholder={
              doc.blocks.length === 1 ? "Write, type / for blocks, or paste an image…" : undefined
            }
            inlines={block.inlines}
            editable={editable}
            addr={{ blockIndex: index }}
            resolvePageTitle={resolvePageTitle}
            registerEl={registerEl}
            onInlinesChange={handleInlinesChange}
            onKeyDown={handleBlockKeyDown}
            onPaste={handleBlockPaste}
            onFocusAddr={(addr) => {
              const range: DocRange = { ...addr, start: 0, end: 0 };
              setActiveRange(range);
              onFormatChange(activeFormatAt(docRef.current, range));
            }}
            onNavigatePage={onNavigatePage}
          />
        );
      case "heading": {
        const tag = block.level === 1 ? "h1" : block.level === 2 ? "h2" : "h3";
        return (
          <EditableInlineBlock
            key={`h-${index}-${block.level}`}
            tag={tag}
            className={`nb-h${block.level} nb-block`}
            placeholder={`Heading ${block.level}`}
            inlines={block.inlines}
            editable={editable}
            addr={{ blockIndex: index }}
            resolvePageTitle={resolvePageTitle}
            registerEl={registerEl}
            onInlinesChange={handleInlinesChange}
            onKeyDown={handleBlockKeyDown}
            onPaste={handleBlockPaste}
            onFocusAddr={(addr) => {
              const range: DocRange = { ...addr, start: 0, end: 0 };
              setActiveRange(range);
              onFormatChange(activeFormatAt(docRef.current, range));
            }}
            onNavigatePage={onNavigatePage}
          />
        );
      }
      case "blockquote":
        return (
          <EditableInlineBlock
            key={`q-${index}`}
            tag="blockquote"
            className="nb-quote nb-block"
            placeholder="Quote"
            inlines={block.inlines}
            editable={editable}
            addr={{ blockIndex: index }}
            resolvePageTitle={resolvePageTitle}
            registerEl={registerEl}
            onInlinesChange={handleInlinesChange}
            onKeyDown={handleBlockKeyDown}
            onPaste={handleBlockPaste}
            onFocusAddr={(addr) => {
              const range: DocRange = { ...addr, start: 0, end: 0 };
              setActiveRange(range);
              onFormatChange(activeFormatAt(docRef.current, range));
            }}
            onNavigatePage={onNavigatePage}
          />
        );
      case "bulletList":
      case "orderedList": {
        const ListTag = block.type === "bulletList" ? "ul" : "ol";
        return (
          <ListTag
            key={`${block.type}-${index}`}
            className={block.type === "bulletList" ? "nb-ul" : "nb-ol"}
          >
            {block.items.map((item, itemIdx) => (
              <EditableInlineBlock
                key={`li-${index}-${itemIdx}`}
                tag="li"
                className="nb-li nb-block"
                inlines={item}
                editable={editable}
                addr={{ blockIndex: index, itemIndex: itemIdx }}
                resolvePageTitle={resolvePageTitle}
                registerEl={registerEl}
                onInlinesChange={handleInlinesChange}
                onKeyDown={handleBlockKeyDown}
                onPaste={handleBlockPaste}
                onFocusAddr={(addr) => {
                  const range: DocRange = { ...addr, start: 0, end: 0 };
                  setActiveRange(range);
                  onFormatChange(activeFormatAt(docRef.current, range));
                }}
                onNavigatePage={onNavigatePage}
              />
            ))}
          </ListTag>
        );
      }
      case "codeBlock":
        return (
          <div key={`code-${index}`} className="nb-code-wrap">
            <textarea
              ref={(el) => registerEl(blockKey({ blockIndex: index }), el)}
              className="nb-code-input fm-mono"
              aria-label="Code block"
              value={block.text}
              readOnly={!editable}
              rows={Math.max(2, block.text.split("\n").length)}
              onFocus={() => {
                const range: DocRange = { blockIndex: index, start: 0, end: 0 };
                setActiveRange(range);
                onFormatChange(activeFormatAt(docRef.current, range));
              }}
              onChange={(event) => {
                onChangeDoc(
                  updateCodeBlockAt(docRef.current, index, event.target.value),
                  false,
                  "Edit code",
                );
              }}
              onKeyDown={(event) => {
                if (event.key === "Backspace" && !block.text && editable) {
                  event.preventDefault();
                  const { doc: nextDoc, point } = removeBlockAt(docRef.current, index);
                  pendingFocusRef.current = point;
                  onChangeDoc(nextDoc, true, "Remove code block");
                }
              }}
            />
          </div>
        );
      case "divider":
        return (
          <div key={`hr-${index}`} className="nb-divider-row">
            <hr className="nb-divider" />
            {editable && (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Remove divider"
                title="Remove divider"
                onClick={() => {
                  const { doc: nextDoc, point } = removeBlockAt(docRef.current, index);
                  pendingFocusRef.current = point;
                  onChangeDoc(nextDoc, true, "Remove divider");
                }}
              >
                <Trash2 />
              </Button>
            )}
          </div>
        );
      case "imageBlock": {
        const rec = content[block.imageId];
        const img = rec?.type === "image" ? (rec as ImageRecord) : undefined;
        const src = img ? blobUrls[img.blobId] : undefined;
        return (
          <figure key={`img-${index}-${block.imageId}`} className="nb-editor-figure">
            <div className="nb-editor-img-wrap">
              {src ? (
                <img
                  className="nb-editor-img"
                  src={src}
                  alt={block.caption || "Notebook image"}
                  width={img?.w}
                  height={img?.h}
                  onClick={() => onOpenLightbox({ src, caption: block.caption })}
                />
              ) : (
                <div className="nb-read-img-placeholder" role="status">
                  {img ? "Loading image…" : "Missing image"}
                </div>
              )}
              <div className="nb-editor-img-actions fm-dark">
                {src && (
                  <Button
                    size="icon-xs"
                    aria-label="Inspect image"
                    title="Inspect image"
                    onClick={() => onOpenLightbox({ src, caption: block.caption })}
                  >
                    <Maximize2 />
                  </Button>
                )}
                {editable && (
                  <Button
                    size="icon-xs"
                    aria-label="Remove image"
                    title="Remove image"
                    onClick={() => {
                      const { doc: nextDoc, point } = removeBlockAt(docRef.current, index);
                      pendingFocusRef.current = point;
                      onChangeDoc(nextDoc, true, "Remove image");
                    }}
                  >
                    <Trash2 />
                  </Button>
                )}
              </div>
            </div>
            <input
              type="text"
              className="nb-editor-caption"
              placeholder="Add caption…"
              aria-label="Image caption"
              value={block.caption}
              readOnly={!editable}
              onChange={(event) =>
                onChangeDoc(
                  updateImageCaptionAt(docRef.current, index, event.target.value),
                  false,
                  "Edit caption",
                )
              }
            />
          </figure>
        );
      }
    }
  };

  return (
    <div
      ref={rootRef}
      className="nb-editor-surface"
      onDragOver={handleDragOver}
      onDragLeave={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) {
          setDropTarget(null);
        }
      }}
      onDrop={handleDrop}
    >
      {doc.blocks.map(renderDocBlock)}

      {dropTarget && (
        <div
          className="nb-drop-caret"
          style={{
            left: dropTarget.caret.left,
            top: dropTarget.caret.top,
            height: dropTarget.caret.height,
          }}
          aria-hidden="true"
        >
          <span className="nb-drop-caret-tag">Link → {draggedPageTitle}</span>
        </div>
      )}

      {bubbleRect && editable && (
        <NotebookBubbleMenu
          rect={bubbleRect}
          format={currentFormat}
          onToggleMark={applyMark}
          onSetBlock={applyBlock}
          onRequestLink={openLinkPopover}
        />
      )}

      {slash && editable && (
        <NotebookSlashMenu
          rect={slash.rect}
          items={filterSlashItems(slash.query)}
          activeIndex={slash.activeIndex}
          onSelect={applySlashCommand}
          onHover={(index) => setSlash((prev) => (prev ? { ...prev, activeIndex: index } : null))}
        />
      )}

      {linkPopover && editable && (
        <NotebookLinkPopover
          rect={linkPopover.rect}
          initialHref={linkPopover.initialHref}
          onApply={(href) => {
            const { doc: nextDoc, range: nextRange } = setInlineLink(
              docRef.current,
              linkPopover.range,
              href,
            );
            setLinkPopover(null);
            onChangeDoc(nextDoc, true, href ? "Add link" : "Remove link");
            const el = blockElsRef.current.get(blockKey(nextRange));
            if (el) {
              requestAnimationFrame(() =>
                restoreBlockSelection(el, nextRange.start, nextRange.end),
              );
            }
          }}
          onClose={() => setLinkPopover(null)}
        />
      )}
    </div>
  );
});
