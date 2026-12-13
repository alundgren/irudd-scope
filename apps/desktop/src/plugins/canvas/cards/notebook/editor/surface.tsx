import {
  forwardRef,
  memo,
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
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { Maximize2, Trash2 } from "lucide-react";
import { Button } from "../../../../../renderer/components/ui/button.tsx";
import type { CanvasImageMime, CardContent } from "../../../contract.ts";
import type { ImageRecord, PageRecord } from "../contract.ts";
import type { Doc } from "../doc.ts";
import type { LightboxImage } from "../lightbox.tsx";
import {
  extractClipboardImages,
  linesToHtml,
  linesToPlainText,
  sanitizeHtmlToBlocks,
  sanitizePlainTextToBlocks,
} from "./clipboard.ts";
import {
  activeFormat,
  applyInputRule,
  backspaceAtLineStart,
  deleteAtLineEnd,
  deleteRange,
  insertImage,
  insertLines,
  insertPageLink,
  insertText,
  marksAt,
  removeLine,
  setImageCaption,
  setLineKind,
  setLink,
  sliceLines,
  splitLine,
  toggleMark,
  type ActiveFormatState,
  type BlockTargetKind,
  type Edit,
} from "./commands.ts";
import {
  caretRect,
  domPointToPos,
  fillLine,
  forgetLine,
  lineElement,
  posFromPoint,
  readSelection,
  writeSelection,
  type ResolvePageTitle,
} from "./dom.ts";
import {
  atomSel,
  caret,
  clampSel,
  comparePos,
  docToLines,
  emptyParagraph,
  endOfDoc,
  isAtom,
  isCode,
  isCollapsed,
  isRich,
  isText,
  lineLength,
  linesToDoc,
  sameSel,
  selRange,
  selectedAtom,
  sliceInlines,
  trimTrailingLineStart,
  type ImageLine,
  type Line,
  type Marks,
  type Pos,
  type Sel,
  type TextLine,
} from "./lines.ts";
import {
  NotebookBubbleMenu,
  NotebookLinkPopover,
  NotebookSlashMenu,
  filterSlashItems,
} from "./menus.tsx";

export const NOTEBOOK_PAGE_DRAG_MIME = "application/x-scope-notebook-page";

export type NotebookEditorHandle = {
  toggleMark: (mark: "bold" | "italic" | "code") => void;
  setBlock: (kind: BlockTargetKind) => void;
  openLinkPopover: () => void;
  closePopovers: () => boolean;
  focusStart: () => void;
  /**
   * Puts a stored image at the caret and returns the page with it, without reporting a
   * change: the caller saves the image record and the page text in one write.
   */
  insertImage: (imageId: string) => Doc | null;
};

type Rect = { left: number; top: number };

type SlashState = {
  line: number;
  slashOffset: number;
  query: string;
  activeIndex: number;
  rect: Rect;
};

type DropTarget = { pos: Pos; caret: { left: number; top: number; height: number } };

const LINE_TAGS = {
  paragraph: "p",
  h1: "h1",
  h2: "h2",
  h3: "h3",
  quote: "blockquote",
  bullet: "li",
  ordered: "li",
  code: "pre",
} as const;

const LINE_CLASSES: Record<TextLine["kind"], string> = {
  paragraph: "nb-p nb-block",
  h1: "nb-h1 nb-block",
  h2: "nb-h2 nb-block",
  h3: "nb-h3 nb-block",
  quote: "nb-quote nb-block",
  bullet: "nb-li nb-block",
  ordered: "nb-li nb-block",
  code: "nb-code-block nb-block",
};

const LINE_PLACEHOLDERS: Partial<Record<TextLine["kind"], string>> = {
  h1: "Heading 1",
  h2: "Heading 2",
  h3: "Heading 3",
  quote: "Quote",
  code: "Code",
};

/** One text line. React owns the element; `fillLine` owns the text inside it. */
const TextLineView = memo(function TextLineView({
  line,
  index,
  placeholder,
  resolvePageTitle,
  composingLine,
}: {
  line: TextLine;
  index: number;
  placeholder: string | undefined;
  resolvePageTitle: ResolvePageTitle;
  composingLine: RefObject<number | null>;
}) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    // The browser is drawing composed text in this line; redrawing it would cancel that.
    if (composingLine.current === index) return;
    if (ref.current) fillLine(ref.current, line, resolvePageTitle);
  });
  const Tag = LINE_TAGS[line.kind];
  return (
    <Tag
      ref={ref as never}
      className={LINE_CLASSES[line.kind]}
      data-line={index}
      data-empty={lineLength(line) === 0 ? "true" : undefined}
      data-placeholder={placeholder}
      spellCheck={line.kind === "code" ? false : undefined}
    />
  );
});

function isControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("input, textarea, button, select") !== null;
}

function DividerAtom({
  index,
  selected,
  editable,
  onSelect,
  onRemove,
}: {
  index: number;
  selected: boolean;
  editable: boolean;
  onSelect: (index: number) => void;
  onRemove: (index: number) => void;
}) {
  return (
    <div
      className="nb-divider-row"
      contentEditable={false}
      data-line={index}
      data-atom=""
      data-selected={selected ? "true" : undefined}
      onMouseDown={(event) => {
        if (isControl(event.target)) return;
        event.preventDefault();
        onSelect(index);
      }}
    >
      <hr className="nb-divider" />
      {editable && (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Remove divider"
          title="Remove divider"
          onClick={() => onRemove(index)}
        >
          <Trash2 />
        </Button>
      )}
    </div>
  );
}

function ImageAtom({
  line,
  index,
  selected,
  editable,
  record,
  src,
  onSelect,
  onRemove,
  onCaption,
  onOpenLightbox,
}: {
  line: ImageLine;
  index: number;
  selected: boolean;
  editable: boolean;
  record: ImageRecord | undefined;
  src: string | undefined;
  onSelect: (index: number) => void;
  onRemove: (index: number) => void;
  onCaption: (index: number, caption: string) => void;
  onOpenLightbox: (img: LightboxImage) => void;
}) {
  return (
    <figure
      className="nb-editor-figure"
      contentEditable={false}
      data-line={index}
      data-atom=""
      data-selected={selected ? "true" : undefined}
      onMouseDown={(event: MouseEvent<HTMLElement>) => {
        const target = event.target as Element;
        if (isControl(target) || target.closest("img")) return;
        event.preventDefault();
        onSelect(index);
      }}
    >
      <div className="nb-editor-img-wrap">
        {src ? (
          <img
            className="nb-editor-img"
            src={src}
            alt={line.caption || "Notebook image"}
            width={record?.w}
            height={record?.h}
            draggable={false}
            onClick={() => onOpenLightbox({ src, caption: line.caption })}
          />
        ) : (
          <div className="nb-read-img-placeholder" role="status">
            {record ? "Loading image…" : "Missing image"}
          </div>
        )}
        <div className="nb-editor-img-actions fm-dark">
          {src && (
            <Button
              size="icon-xs"
              aria-label="Inspect image"
              title="Inspect image"
              onClick={() => onOpenLightbox({ src, caption: line.caption })}
            >
              <Maximize2 />
            </Button>
          )}
          {editable && (
            <Button
              size="icon-xs"
              aria-label="Remove image"
              title="Remove image"
              onClick={() => onRemove(index)}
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
        value={line.caption}
        readOnly={!editable}
        onChange={(event) => onCaption(index, event.target.value)}
      />
    </figure>
  );
}

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return null;
}

/**
 * The text editor for an open Notebook page. The whole page is one editable element, so a
 * selection can cross lines, lists and images. The browser never edits it directly: every
 * `beforeinput` is cancelled and applied to the line model in `commands.ts`, the changed
 * lines are redrawn, and the selection is put back from the model. Text typed through an
 * input method is the one exception, because the browser has to draw it while it is being
 * composed; it is added to the model when the composition ends.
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
    onPasteImage: (bytes: Uint8Array, mime: CanvasImageMime) => Promise<boolean>;
    onFormatChange: (format: ActiveFormatState) => void;
    onNavigatePage: (pageId: string) => void;
    onOpenLightbox: (img: LightboxImage) => void;
    onEndDragPage: () => void;
    onStep: (direction: "undo" | "redo") => void;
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
    onStep,
  },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLElement | null | undefined>(undefined);

  // The page this editor last reported keeps its lines, so unchanged lines stay the same
  // objects and are not redrawn. Any other page, such as one from undo, is split afresh.
  const reportedRef = useRef<{ doc: Doc; lines: Line[] } | null>(null);
  const lines = useMemo(
    () => (reportedRef.current?.doc === doc ? reportedRef.current.lines : docToLines(doc)),
    [doc],
  );
  const linesRef = useRef(lines);
  linesRef.current = lines;

  const [sel, setSel] = useState<Sel | null>(null);
  const selRef = useRef<Sel | null>(null);
  const afterRenderRef = useRef<{ sel: Sel; focus: boolean } | null>(null);
  const [focused, setFocused] = useState(false);

  // Marks switched on or off with nothing selected. They apply to text typed at `at`.
  const [typingMarks, setTypingMarks] = useState<{ at: Pos; marks: Marks } | null>(null);
  const typingMarksRef = useRef(typingMarks);
  typingMarksRef.current = typingMarks;
  const composingRef = useRef<{ start: Pos; marks: Marks | null } | null>(null);
  const composingLineRef = useRef<number | null>(null);

  const [bubbleRect, setBubbleRect] = useState<Rect | null>(null);
  const bubbleRectRef = useRef(bubbleRect);
  bubbleRectRef.current = bubbleRect;
  const [slash, setSlash] = useState<SlashState | null>(null);
  const slashRef = useRef(slash);
  slashRef.current = slash;
  const [linkPopover, setLinkPopover] = useState<{
    rect: Rect;
    sel: Sel;
    initialHref: string;
  } | null>(null);
  const linkPopoverRef = useRef(linkPopover);
  linkPopoverRef.current = linkPopover;
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);

  const resolvePageTitle = useCallback<ResolvePageTitle>(
    (pageId) => {
      const rec = content[pageId];
      if (rec?.type === "page") return { title: (rec as PageRecord).title, missing: false };
      return { title: "Missing page", missing: true };
    },
    [content],
  );
  const resolvePageTitleRef = useRef(resolvePageTitle);
  resolvePageTitleRef.current = resolvePageTitle;

  const relativeRect = useCallback((clientRect: { left: number; top: number }): Rect => {
    const wrap = wrapRef.current;
    if (!wrap) return { left: 16, top: 16 };
    const box = wrap.getBoundingClientRect();
    return {
      left: Math.max(8, Math.min(box.width - 220, clientRect.left - box.left)),
      top: Math.max(8, clientRect.top - box.top),
    };
  }, []);

  const rememberSel = useCallback((next: Sel) => {
    selRef.current = next;
    setSel((prev) => (sameSel(prev, next) ? prev : next));
  }, []);

  /** The selection right now: the browser's when it is inside the editor, else the last known. */
  const currentSel = useCallback((): Sel | null => {
    const root = rootRef.current;
    const fromDom = root ? readSelection(root) : null;
    if (fromDom) {
      const current = linesRef.current;
      rememberSel(trimTrailingLineStart(current, clampSel(current, fromDom)));
    }
    return selRef.current;
  }, [rememberSel]);

  const scrollToCaret = useCallback((pos: Pos) => {
    const root = rootRef.current;
    if (!root) return;
    if (scrollerRef.current === undefined) scrollerRef.current = scrollParent(root);
    const scroller = scrollerRef.current;
    const rect = caretRect(root, pos);
    if (!scroller || !rect || rect.height === 0) return;
    const box = scroller.getBoundingClientRect();
    const margin = 24;
    if (rect.bottom > box.bottom - margin)
      scroller.scrollTop += rect.bottom - (box.bottom - margin);
    else if (rect.top < box.top + margin) scroller.scrollTop -= box.top + margin - rect.top;
  }, []);

  /** Moves the selection without changing the page. */
  const applySel = useCallback(
    (next: Sel) => {
      const root = rootRef.current;
      rememberSel(next);
      if (!root) return;
      if (root.ownerDocument.activeElement !== root) root.focus({ preventScroll: true });
      writeSelection(root, next);
      scrollToCaret(next.focus);
    },
    [rememberSel, scrollToCaret],
  );

  /** Reports an edit and redraws before returning, so the next key press sees the new page. */
  const commit = useCallback(
    (edit: Edit, immediate: boolean, label: string) => {
      if (edit.lines === linesRef.current) {
        applySel(edit.sel);
        return;
      }
      const nextDoc = linesToDoc(edit.lines);
      reportedRef.current = { doc: nextDoc, lines: edit.lines };
      linesRef.current = edit.lines;
      selRef.current = edit.sel;
      afterRenderRef.current = { sel: edit.sel, focus: true };
      flushSync(() => {
        setSel(edit.sel);
        onChangeDoc(nextDoc, immediate, label);
      });
    },
    [applySel, onChangeDoc],
  );

  // After a redraw the browser's selection points at replaced nodes, so set it again.
  useLayoutEffect(() => {
    const root = rootRef.current;
    // Moving the selection while text is being composed would cancel the composition.
    if (!root || composingRef.current) return;
    const after = afterRenderRef.current;
    afterRenderRef.current = null;
    const hasFocus = () => root.ownerDocument.activeElement === root;
    if (after) {
      if (after.focus && !hasFocus()) root.focus({ preventScroll: true });
      if (hasFocus()) {
        writeSelection(root, after.sel);
        scrollToCaret(after.sel.focus);
      }
      return;
    }
    if (hasFocus() && selRef.current) {
      const next = clampSel(lines, selRef.current);
      selRef.current = next;
      writeSelection(root, next);
    }
  }, [lines, scrollToCaret]);

  const clearTypingMarks = useCallback(() => {
    if (typingMarksRef.current) setTypingMarks(null);
  }, []);

  const typingMarksAt = (pos: Pos): Marks | null => {
    const pending = typingMarksRef.current;
    return pending && comparePos(pending.at, pos) === 0 ? pending.marks : null;
  };

  /** Opens, updates or closes the slash menu for the text before the caret. */
  const refreshSlash = (edit: Edit) => {
    const pos = edit.sel.focus;
    const line = edit.lines[pos.line];
    const root = rootRef.current;
    if (!root || !isCollapsed(edit.sel) || !isRich(line)) {
      setSlash(null);
      return;
    }
    const before = sliceInlines(line.inlines, 0, pos.offset)
      .map((node) => (node.type === "text" ? node.text : "￼"))
      .join("");
    const match = /(?:^|\s)\/([A-Za-z0-9]*)$/.exec(before);
    if (!match) {
      setSlash(null);
      return;
    }
    const query = match[1]!;
    const slashOffset = pos.offset - query.length - 1;
    const rect = caretRect(root, pos);
    setSlash((prev) => ({
      line: pos.line,
      slashOffset,
      query,
      activeIndex:
        prev?.line === pos.line && prev.slashOffset === slashOffset ? prev.activeIndex : 0,
      rect: relativeRect({ left: rect?.left ?? 0, top: (rect?.bottom ?? 0) + 4 }),
    }));
  };

  const typeText = (text: string, range: Sel, marks: Marks | null = null) => {
    const current = linesRef.current;
    const typed = isCollapsed(range) ? (marks ?? typingMarksAt(range.focus)) : marks;
    const edit = insertText(current, range, text, typed);
    clearTypingMarks();
    const rule = applyInputRule(edit.lines, edit.sel.focus);
    if (rule) {
      setSlash(null);
      commit(rule, true, "Format block");
      return;
    }
    commit(edit, false, "Edit page");
    refreshSlash(edit);
  };

  const enter = () => {
    const current = currentSel();
    if (!current) return;
    clearTypingMarks();
    setSlash(null);
    commit(splitLine(linesRef.current, current), true, "Edit page");
  };

  const applyMark = useCallback(
    (mark: "bold" | "italic" | "code") => {
      if (!editable) return;
      const current = currentSel();
      if (!current) return;
      const all = linesRef.current;
      if (!isCollapsed(current)) {
        commit(toggleMark(all, current, mark), true, `Format ${mark}`);
        return;
      }
      const line = all[current.focus.line];
      if (!isRich(line)) return;
      const pending = typingMarksRef.current;
      const marks: Marks = {
        ...(pending && comparePos(pending.at, current.focus) === 0
          ? pending.marks
          : marksAt(line.inlines, current.focus.offset)),
      };
      if (marks[mark]) delete marks[mark];
      else marks[mark] = true;
      setTypingMarks({ at: current.focus, marks });
      applySel(current);
    },
    [applySel, commit, currentSel, editable],
  );

  const applyBlock = useCallback(
    (kind: BlockTargetKind) => {
      if (!editable) return;
      const all = linesRef.current;
      const current = currentSel() ?? caret(endOfDoc(all));
      setSlash(null);
      setBubbleRect(null);
      commit(setLineKind(all, current, kind), true, "Format block");
    },
    [commit, currentSel, editable],
  );

  const openLinkPopover = useCallback(() => {
    const root = rootRef.current;
    if (!editable || !root) return;
    const all = linesRef.current;
    const current = currentSel() ?? caret(endOfDoc(all));
    const rect = caretRect(root, selRange(current).from);
    setBubbleRect(null);
    setSlash(null);
    setLinkPopover({
      rect: relativeRect({ left: rect?.left ?? 100, top: (rect?.bottom ?? 100) + 6 }),
      sel: current,
      initialHref: activeFormat(all, current).href ?? "",
    });
  }, [currentSel, editable, relativeRect]);

  useImperativeHandle(
    ref,
    () => ({
      toggleMark: applyMark,
      setBlock: applyBlock,
      openLinkPopover,
      closePopovers: () => {
        if (linkPopoverRef.current) {
          setLinkPopover(null);
          return true;
        }
        if (slashRef.current) {
          setSlash(null);
          return true;
        }
        if (bubbleRectRef.current) {
          setBubbleRect(null);
          return true;
        }
        return false;
      },
      focusStart: () => applySel(caret({ line: 0, offset: 0 })),
      insertImage: (imageId) => {
        const all = linesRef.current;
        const at = clampSel(all, selRef.current ?? caret(endOfDoc(all))).focus;
        const edit = insertImage(all, at, imageId);
        const nextDoc = linesToDoc(edit.lines);
        reportedRef.current = { doc: nextDoc, lines: edit.lines };
        linesRef.current = edit.lines;
        selRef.current = edit.sel;
        // The upload took a while; do not pull focus back if the person moved on.
        afterRenderRef.current = { sel: edit.sel, focus: false };
        setSel(edit.sel);
        return nextDoc;
      },
    }),
    [applyBlock, applyMark, applySel, openLinkPopover],
  );

  const applySlashCommand = (kind: BlockTargetKind) => {
    const open = slashRef.current;
    if (!open) return;
    const all = linesRef.current;
    const from = { line: open.line, offset: open.slashOffset };
    const to = { line: open.line, offset: open.slashOffset + 1 + open.query.length };
    const cleaned = deleteRange(all, from, to);
    setSlash(null);
    commit(setLineKind(cleaned.lines, cleaned.sel, kind), true, "Insert block");
  };

  /** The range the browser wants to change, which can differ from the selection. */
  const targetSel = (event: InputEvent): Sel | null => {
    const root = rootRef.current;
    const range = event.getTargetRanges?.()[0];
    if (!root || !range) return null;
    const anchor = domPointToPos(root, range.startContainer, range.startOffset);
    const focus = range.collapsed
      ? anchor
      : domPointToPos(root, range.endContainer, range.endOffset, true);
    return anchor && focus ? clampSel(linesRef.current, { anchor, focus }) : null;
  };

  const deleteInput = (event: InputEvent) => {
    const current = currentSel();
    if (!current) return;
    const all = linesRef.current;
    const backward = event.inputType.endsWith("Backward");
    const forward = event.inputType.endsWith("Forward");
    clearTypingMarks();

    let range = current;
    if (isCollapsed(current)) {
      const pos = current.focus;
      const line = all[pos.line]!;
      const besideAtom =
        isAtom(line) && ((backward && pos.offset === 1) || (forward && pos.offset === 0));
      if (besideAtom) {
        applySel(atomSel(pos.line));
        return;
      }
      if (backward && pos.offset === 0) {
        commit(backspaceAtLineStart(all, pos), true, "Edit page");
        return;
      }
      if (forward && pos.offset === lineLength(line)) {
        commit(deleteAtLineEnd(all, pos), true, "Edit page");
        return;
      }
      // The browser's range covers a whole word, line or emoji as the key press asks.
      const target = targetSel(event);
      if (target && !isCollapsed(target)) {
        range = target;
      } else if ((backward || forward) && isText(line)) {
        const text = isRich(line)
          ? line.inlines.map((n) => (n.type === "text" ? n.text : "￼")).join("")
          : line.text;
        const index = backward ? pos.offset - 1 : pos.offset;
        const pairStart = backward ? index - 1 : index;
        const isPair =
          /[\uD800-\uDBFF]/.test(text[pairStart] ?? "") &&
          /[\uDC00-\uDFFF]/.test(text[pairStart + 1] ?? "");
        const step = isPair ? 2 : 1;
        range = {
          anchor: { line: pos.line, offset: pos.offset + (backward ? -step : step) },
          focus: pos,
        };
      } else {
        return;
      }
    }
    const edit = deleteRange(all, range.anchor, range.focus);
    // Removing a line break, divider or image is its own undo step; deleted characters
    // are saved together with the typing around them.
    const wholeLines = range.anchor.line !== range.focus.line || selectedAtom(all, range) !== null;
    commit(edit, wholeLines, "Edit page");
    refreshSlash(edit);
  };

  const onBeforeInput = (event: InputEvent) => {
    if (isControl(event.target)) return;
    // Composed text is drawn by the browser and added to the model when composition ends.
    if (event.isComposing || composingRef.current || event.inputType.includes("Composition")) {
      return;
    }
    event.preventDefault();
    const type = event.inputType;
    if (type === "historyUndo" || type === "historyRedo") {
      onStep(type === "historyUndo" ? "undo" : "redo");
      return;
    }
    if (type === "insertText" || type === "insertReplacementText") {
      const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
      const current = currentSel();
      if (!text || !current) return;
      // Autocorrect and spelling fixes replace a range that is not the selection.
      const target = targetSel(event);
      const replaces = target && !isCollapsed(target) && isCollapsed(current);
      typeText(text, replaces || type === "insertReplacementText" ? (target ?? current) : current);
      return;
    }
    if (type === "insertParagraph" || type === "insertLineBreak") enter();
    else if (type.startsWith("delete")) deleteInput(event);
    else if (type === "formatBold") applyMark("bold");
    else if (type === "formatItalic") applyMark("italic");
    // Every other input type, such as a text drop or underline, is left out on purpose.
  };

  const onCompositionStart = () => {
    const current = currentSel();
    if (!current) return;
    const line = linesRef.current[current.focus.line];
    // Composition needs a caret in text, so clear a selection or step off an image first.
    if (!isCollapsed(current) || isAtom(line)) {
      commit(insertText(linesRef.current, current, ""), false, "Edit page");
    }
    const start = selRef.current!.focus;
    composingRef.current = { start, marks: typingMarksAt(start) };
    composingLineRef.current = start.line;
  };

  const onCompositionEnd = (event: CompositionEvent) => {
    const composing = composingRef.current;
    composingRef.current = null;
    composingLineRef.current = null;
    const root = rootRef.current;
    if (!composing || !root) return;
    const el = lineElement(root, composing.start.line);
    const line = linesRef.current[composing.start.line];
    // Put the line back as the model has it, then add the composed text through the model.
    if (el && isText(line)) {
      forgetLine(el);
      fillLine(el, line, resolvePageTitleRef.current);
    }
    if (event.data) typeText(event.data, caret(composing.start), composing.marks);
    else applySel(caret(composing.start));
  };

  const nativeHandlers = { onBeforeInput, onCompositionStart, onCompositionEnd };
  const nativeHandlersRef = useRef(nativeHandlers);
  nativeHandlersRef.current = nativeHandlers;

  // React's onBeforeInput is not the browser's `beforeinput`, so listen on the element.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !editable) return;
    const beforeInput = (event: InputEvent) => nativeHandlersRef.current.onBeforeInput(event);
    const compositionStart = () => nativeHandlersRef.current.onCompositionStart();
    const compositionEnd = (event: CompositionEvent) =>
      nativeHandlersRef.current.onCompositionEnd(event);
    root.addEventListener("beforeinput", beforeInput);
    root.addEventListener("compositionstart", compositionStart);
    root.addEventListener("compositionend", compositionEnd);
    return () => {
      root.removeEventListener("beforeinput", beforeInput);
      root.removeEventListener("compositionstart", compositionStart);
      root.removeEventListener("compositionend", compositionEnd);
    };
  }, [editable]);

  useEffect(() => {
    const onSelectionChange = () => {
      const root = rootRef.current;
      if (!root || composingRef.current) return;
      const fromDom = readSelection(root);
      if (!fromDom) {
        setBubbleRect(null);
        return;
      }
      const all = linesRef.current;
      const next = trimTrailingLineStart(all, clampSel(all, fromDom));
      rememberSel(next);

      const pending = typingMarksRef.current;
      if (pending && !(isCollapsed(next) && comparePos(pending.at, next.focus) === 0)) {
        setTypingMarks(null);
      }
      const open = slashRef.current;
      if (open) {
        const { line, offset } = next.focus;
        const inQuery =
          isCollapsed(next) &&
          line === open.line &&
          offset > open.slashOffset &&
          offset <= open.slashOffset + 1 + open.query.length;
        if (!inQuery) setSlash(null);
      }

      const domSel = root.ownerDocument.getSelection();
      const showBubble =
        editable &&
        !isCollapsed(next) &&
        selectedAtom(all, next) === null &&
        !linkPopoverRef.current;
      const range = showBubble && domSel?.rangeCount ? domSel.getRangeAt(0) : null;
      const rect =
        range && typeof range.getBoundingClientRect === "function"
          ? range.getBoundingClientRect()
          : null;
      if (rect && (rect.width > 0 || rect.height > 0)) {
        setBubbleRect(relativeRect({ left: rect.left + rect.width / 2 - 104, top: rect.top - 42 }));
      } else {
        setBubbleRect(null);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [editable, relativeRect, rememberSel]);

  const visibleSel = useMemo(() => (sel ? clampSel(lines, sel) : null), [lines, sel]);
  const format = useMemo(() => {
    const marksHere =
      visibleSel && typingMarks && comparePos(typingMarks.at, visibleSel.focus) === 0
        ? typingMarks.marks
        : null;
    return activeFormat(lines, visibleSel, marksHere);
  }, [lines, visibleSel, typingMarks]);
  useEffect(() => onFormatChange(format), [format, onFormatChange]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!editable || isControl(event.target)) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    if (slash) {
      const items = filterSlashItems(slash.query);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setSlash((prev) =>
          prev && items.length
            ? { ...prev, activeIndex: (prev.activeIndex + step + items.length) % items.length }
            : prev,
        );
        return;
      }
      if (event.key === "Enter" && items.length > 0) {
        event.preventDefault();
        applySlashCommand(items[Math.min(slash.activeIndex, items.length - 1)]!.id);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSlash(null);
        return;
      }
    }

    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      const mark = key === "b" ? "bold" : key === "i" ? "italic" : key === "e" ? "code" : null;
      if (mark) {
        event.preventDefault();
        applyMark(mark);
        return;
      }
      if (key === "k") {
        event.preventDefault();
        openLinkPopover();
        return;
      }
    }

    if (event.key === "Enter") {
      event.preventDefault();
      enter();
      return;
    }

    const all = linesRef.current;
    if (event.key === "Tab" && !mod && !event.altKey) {
      const current = currentSel();
      // Tab indents inside a code block; everywhere else it moves focus as usual.
      if (current && isCode(all[current.focus.line])) {
        event.preventDefault();
        if (!event.shiftKey) typeText("  ", current);
      }
      return;
    }

    const back = event.key === "ArrowLeft" || event.key === "ArrowUp";
    const forth = event.key === "ArrowRight" || event.key === "ArrowDown";
    if ((!back && !forth) || event.shiftKey || mod || event.altKey) return;
    const current = currentSel();
    if (!current) return;

    // The browser cannot put a caret on a divider or image, so arrows select it as a whole.
    const atom = selectedAtom(all, current);
    if (atom !== null) {
      event.preventDefault();
      const target = atom + (back ? -1 : 1);
      const line = all[target];
      if (!line) {
        if (forth) {
          const next = [...all, emptyParagraph()];
          commit(
            { lines: next, sel: caret({ line: next.length - 1, offset: 0 }) },
            true,
            "Edit page",
          );
        }
        return;
      }
      applySel(
        isAtom(line)
          ? atomSel(target)
          : caret({ line: target, offset: back ? lineLength(line) : 0 }),
      );
      return;
    }
    if (!isCollapsed(current)) return;
    const pos = current.focus;
    const atEnd = pos.offset === lineLength(all[pos.line]!);
    if (event.key === "ArrowRight" && atEnd && isAtom(all[pos.line + 1])) {
      event.preventDefault();
      applySel(atomSel(pos.line + 1));
    } else if (event.key === "ArrowLeft" && pos.offset === 0 && isAtom(all[pos.line - 1])) {
      event.preventDefault();
      applySel(atomSel(pos.line - 1));
    }
  };

  const pageTitle = (pageId: string) => resolvePageTitle(pageId).title;

  const onCopyOrCut = (event: ClipboardEvent<HTMLDivElement>, cut: boolean) => {
    if (isControl(event.target)) return;
    const current = currentSel();
    if (!current || isCollapsed(current)) return;
    const all = linesRef.current;
    const copied = sliceLines(all, current);
    event.clipboardData.setData("text/html", linesToHtml(copied, pageTitle));
    event.clipboardData.setData("text/plain", linesToPlainText(copied, pageTitle));
    event.preventDefault();
    if (cut && editable) commit(deleteRange(all, current.anchor, current.focus), true, "Cut");
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (isControl(event.target)) return;
    event.preventDefault();
    if (!editable) return;
    const all = linesRef.current;
    const current = currentSel() ?? caret(endOfDoc(all));
    const plain = event.clipboardData.getData("text/plain");

    // An image is pasted only when no text comes with it, so cells copied from a
    // spreadsheet paste as text and not as the picture of them.
    const images = extractClipboardImages(event.clipboardData);
    if (images.length > 0 && !plain) {
      void (async () => {
        for (const file of images) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          if (!(await onPasteImage(bytes, file.type as CanvasImageMime))) break;
        }
      })();
      return;
    }

    // Text pasted into a code block stays plain; the paste lands where the selection starts.
    if (isCode(all[selRange(current).from.line])) {
      if (plain) commit(insertText(all, current, plain), true, "Paste text");
      return;
    }
    const html = event.clipboardData.getData("text/html");
    let blocks = html ? sanitizeHtmlToBlocks(html) : [];
    if (!blocks.length) blocks = sanitizePlainTextToBlocks(plain);
    if (!blocks.length) return;
    // A copied image is kept only when it belongs to this notebook.
    const pasted = docToLines({ blocks }).filter(
      (line) => line.kind !== "image" || content[line.imageId]?.type === "image",
    );
    clearTypingMarks();
    commit(insertLines(all, current, pasted), true, "Paste text");
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    const chip = target.closest<HTMLElement>("[data-page-link]");
    if (chip?.dataset.pageLink && chip.dataset.missing !== "true") {
      event.preventDefault();
      onNavigatePage(chip.dataset.pageLink);
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a.nb-ext-link");
    if (link?.href) {
      event.preventDefault();
      void window.scope?.canvasOpenLink?.(link.href).catch(() => {});
    }
  };

  const resolveDrop = (clientX: number, clientY: number): DropTarget | null => {
    const root = rootRef.current;
    const wrap = wrapRef.current;
    if (!root || !wrap) return null;
    const pos = posFromPoint(root, linesRef.current, clientX, clientY);
    if (!pos) return null;
    const box = wrap.getBoundingClientRect();
    const rect = caretRect(root, pos);
    return {
      pos,
      caret: {
        left: Math.max(0, (rect?.left ?? box.left) - box.left),
        top: Math.max(0, (rect?.top ?? box.top) - box.top),
        height: Math.max(18, rect?.height ?? 22),
      },
    };
  };

  const isSidebarPageDrag = (event: DragEvent) =>
    Boolean(draggingPageId) ||
    Array.from(event.dataTransfer?.types ?? []).includes(NOTEBOOK_PAGE_DRAG_MIME);

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!editable || !isSidebarPageDrag(event)) return;
    event.dataTransfer.dropEffect = "link";
    setDropTarget(resolveDrop(event.clientX, event.clientY));
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!editable || !isSidebarPageDrag(event)) return;
    const droppedId = event.dataTransfer.getData(NOTEBOOK_PAGE_DRAG_MIME) || draggingPageId || "";
    const resolved = resolveDrop(event.clientX, event.clientY) ?? dropTarget;
    setDropTarget(null);
    onEndDragPage();
    if (!droppedId || content[droppedId]?.type !== "page") return;
    const all = linesRef.current;
    commit(
      insertPageLink(all, resolved?.pos ?? endOfDoc(all), droppedId),
      true,
      "Insert page link",
    );
  };

  const selectAtom = useCallback((index: number) => applySel(atomSel(index)), [applySel]);
  const removeAtom = (index: number, label: string) =>
    commit(removeLine(linesRef.current, index), true, label);
  const changeCaption = (index: number, caption: string) => {
    // The caret is in the caption field, so the page changes without touching the selection.
    const next = setImageCaption(linesRef.current, index, caption);
    const nextDoc = linesToDoc(next);
    reportedRef.current = { doc: nextDoc, lines: next };
    linesRef.current = next;
    onChangeDoc(nextDoc, false, "Edit caption");
  };

  const selectedAtomIndex = focused && visibleSel ? selectedAtom(lines, visibleSel) : null;
  const firstLinePlaceholder =
    lines.length === 1 ? "Write, type / for blocks, or paste an image…" : undefined;

  const renderLine = (line: Line, index: number): ReactNode => {
    if (isText(line)) {
      return (
        <TextLineView
          key={index}
          line={line}
          index={index}
          placeholder={
            line.kind === "paragraph" ? firstLinePlaceholder : LINE_PLACEHOLDERS[line.kind]
          }
          resolvePageTitle={resolvePageTitle}
          composingLine={composingLineRef}
        />
      );
    }
    if (line.kind === "divider") {
      return (
        <DividerAtom
          key={index}
          index={index}
          selected={selectedAtomIndex === index}
          editable={editable}
          onSelect={selectAtom}
          onRemove={(at) => removeAtom(at, "Remove divider")}
        />
      );
    }
    const rec = content[line.imageId];
    const record = rec?.type === "image" ? (rec as ImageRecord) : undefined;
    return (
      <ImageAtom
        key={index}
        line={line}
        index={index}
        selected={selectedAtomIndex === index}
        editable={editable}
        record={record}
        src={record ? blobUrls[record.blobId] : undefined}
        onSelect={selectAtom}
        onRemove={(at) => removeAtom(at, "Remove image")}
        onCaption={changeCaption}
        onOpenLightbox={onOpenLightbox}
      />
    );
  };

  const rendered: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (line.kind !== "bullet" && line.kind !== "ordered") {
      rendered.push(renderLine(line, i));
      i++;
      continue;
    }
    const start = i;
    const items: ReactNode[] = [];
    while (i < lines.length && lines[i]!.kind === line.kind) {
      items.push(renderLine(lines[i]!, i));
      i++;
    }
    rendered.push(
      line.kind === "bullet" ? (
        <ul key={`list-${start}`} className="nb-ul">
          {items}
        </ul>
      ) : (
        <ol key={`list-${start}`} className="nb-ol">
          {items}
        </ol>
      ),
    );
  }

  const draggedPageTitle =
    draggingPageId && content[draggingPageId]?.type === "page"
      ? (content[draggingPageId] as PageRecord).title
      : "Page";

  return (
    <div
      ref={wrapRef}
      className="nb-editor-surface"
      onDragOver={onDragOver}
      onDragLeave={(event) => {
        if (!wrapRef.current?.contains(event.relatedTarget as Node | null)) setDropTarget(null);
      }}
      onDrop={onDrop}
    >
      <div
        ref={rootRef}
        className="nb-editor-content"
        contentEditable={editable}
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="Page text"
        aria-readonly={!editable}
        tabIndex={0}
        data-nb-editable="true"
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
        onCopy={(event) => onCopyOrCut(event, false)}
        onCut={(event) => onCopyOrCut(event, true)}
        onPaste={onPaste}
        onClick={onClick}
        // Text and images are not dragged around inside the page.
        onDragStart={(event) => event.preventDefault()}
      >
        {rendered}
      </div>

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
          format={format}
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
            const target = clampSel(linesRef.current, linkPopover.sel);
            setLinkPopover(null);
            commit(
              setLink(linesRef.current, target, href),
              true,
              href ? "Add link" : "Remove link",
            );
          }}
          onClose={() => setLinkPopover(null)}
        />
      )}
    </div>
  );
});
