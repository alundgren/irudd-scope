import {
  bindDrag,
  createChange,
  createListbox,
  definePrimitive,
  dragThreshold,
  isComposing,
  position,
  type Anchor,
  type ChangeDetails,
  type PrimitiveContext,
} from "@ui-sdk/core";
import type { CanvasImageMime } from "../../../../../canvas-records/contract.ts";
import {
  MAX_IMAGE_WIDTH,
  MIN_IMAGE_WIDTH,
  clampImageWidth,
  steppedImageWidth,
  type Block,
  type ImageFloat,
} from "../blocks.ts";
import { bindPageDrop, bindPageText } from "./binding.ts";
import {
  createCopiedLines,
  linesToPlainText,
  plainTextToLines,
  type CopiedLines,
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
  setImageLayout,
  setLineKind,
  setLink,
  sliceLines,
  splitLine,
  toggleMark,
  type ActiveFormatState,
  type BlockTargetKind,
  type Edit,
  type ImageLayout,
} from "./commands.ts";
import {
  assignIds,
  atomSel,
  caret,
  clampSel,
  comparePos,
  emptyParagraph,
  endOfDoc,
  isAtom,
  isCode,
  isCollapsed,
  isRich,
  isText,
  lineChars,
  lineLength,
  pageLines,
  remapSel,
  sameSel,
  selRange,
  selectedAtom,
  trimTrailingLineStart,
  type Line,
  type Marks,
  type Pos,
  type Sel,
} from "./lines.ts";

/**
 * The Notebook page editor without its drawing: the page's lines, the selection, the open
 * menus, and every edit a person or agent can ask for. An edit goes through `commands.ts`
 * and leaves as one `value` change that says why it happened. `binding.ts` turns browser
 * events into these edits and `surface.tsx` draws the state; neither changes the page.
 */

export type MarkName = "bold" | "italic";

export type EditorChangeReason =
  | "type"
  | "delete"
  | "delete-line"
  | "enter"
  | "input-rule"
  | "format-bold"
  | "format-italic"
  | "set-block"
  | "slash-command"
  | "add-link"
  | "remove-link"
  | "cut"
  | "paste-text"
  | "paste-lines"
  | "insert-image"
  | "insert-page-link"
  | "remove-divider"
  | "remove-image"
  | "edit-caption"
  | "resize-image"
  | "float-image";

export type SlashItem = {
  value: BlockTargetKind;
  label: string;
  hint: string;
  keywords: string[];
};

export const SLASH_ITEMS: readonly SlashItem[] = [
  { value: "h1", label: "Heading 1", hint: "#", keywords: ["h1", "title"] },
  { value: "h2", label: "Heading 2", hint: "##", keywords: ["h2", "section"] },
  { value: "h3", label: "Heading 3", hint: "###", keywords: ["h3", "subheading"] },
  { value: "bulletList", label: "Bulleted list", hint: "-", keywords: ["ul", "bullet"] },
  {
    value: "orderedList",
    label: "Numbered list",
    hint: "1.",
    keywords: ["ol", "ordered"],
  },
  { value: "blockquote", label: "Quote", hint: ">", keywords: ["blockquote", "callout"] },
  { value: "codeBlock", label: "Code block", hint: "```", keywords: ["pre", "snippet"] },
  { value: "divider", label: "Divider", hint: "---", keywords: ["hr", "rule", "line"] },
];

/** What the editor asks of the element that shows the page. `binding.ts` provides it. */
export type EditorView = {
  /** The browser's selection as line positions, or null when it is outside the page text. */
  readSelection: () => Sel | null;
  /** Puts a selection in the browser. With `focus`, the page text takes focus first. */
  showSelection: (sel: Sel, focus: boolean) => void;
  /** The browser changed this line's text itself, so the next drawing starts it afresh. */
  redrawLine: (line: number) => void;
  /** The box around a selection in the drawn text, in window coordinates. */
  rectOf: (sel: Sel) => DOMRect | null;
  /** The position in the text under a point on screen. */
  posAt: (clientX: number, clientY: number, lines: readonly Line[]) => Pos | null;
  /**
   * How wide a line is drawn, in percent of the page text's width. With `dragged`, how wide
   * it would be with that edge moved to `clientX`.
   */
  widthOf: (line: number, dragged?: { edge: "left" | "right"; clientX: number }) => number | null;
};

export type NotebookEditorOptions = {
  value?: Block[];
  defaultValue?: Block[];
  onValueChange?: (value: Block[], details: ChangeDetails<EditorChangeReason>) => void;
  editable?: boolean;
  /** Names a new block. */
  newId: () => string;
  /** Lines copied in this card. Share one between the pages of a card. */
  copies?: CopiedLines;
  /** The ID of a sidebar page being dragged, when the drag itself cannot say. */
  draggingPageId?: string | null;
  pageTitle?: (pageId: string) => string;
  hasPage?: (pageId: string) => boolean;
  hasImage?: (imageId: string) => boolean;
  /** Stores a pasted picture. Answers false to stop after a failure. */
  onPasteImage?: (bytes: Uint8Array, mime: CanvasImageMime) => Promise<boolean>;
  onStep?: (direction: "undo" | "redo") => void;
  onNavigatePage?: (pageId: string) => void;
  onOpenLink?: (href: string) => void;
  onEndDragPage?: () => void;
};

export type SlashState = { line: number; offset: number; query: string };

export type NotebookEditorState = {
  value: Block[];
  editable: boolean;
  dragging: boolean;
  selection: Sel | null;
  /** The browser's selection is inside the page text. */
  selecting: boolean;
  focused: boolean;
  /** Marks switched on or off with nothing selected. They apply to text typed at `at`. */
  typingMarks: { at: Pos; marks: Marks } | null;
  /** The line an input method is writing into. The browser draws it until it is done. */
  composing: number | null;
  slash: SlashState | null;
  highlighted: string | null;
  link: { sel: Sel; href: string } | null;
  imageMenuHidden: boolean;
  drop: Pos | null;
  /** The image whose corner is being dragged, and the width it has under the pointer. */
  resizing: { line: number; width: number } | null;
};

/** The image the selection covers, for the buttons that place it. */
export type SelectedImage = { line: number; float: ImageFloat | undefined };

function optionFields(options: NotebookEditorOptions) {
  return { editable: options.editable ?? true, dragging: Boolean(options.draggingPageId) };
}

const shownSelection = (state: NotebookEditorState): Sel | null =>
  state.selection ? clampSel(pageLines(state.value), state.selection) : null;

export function formatOf(state: NotebookEditorState): ActiveFormatState {
  const sel = shownSelection(state);
  const pending = state.typingMarks;
  const marks = sel && pending && comparePos(pending.at, sel.focus) === 0 ? pending.marks : null;
  return activeFormat(pageLines(state.value), sel, marks);
}

function selectedImage(state: NotebookEditorState): SelectedImage | null {
  const sel = shownSelection(state);
  const lines = pageLines(state.value);
  const index = sel ? selectedAtom(lines, sel) : null;
  const line = index === null ? undefined : lines[index];
  return line?.kind === "image" ? { line: index!, float: line.float } : null;
}

/** The buttons that place an image float over it while it is selected. */
function imageMenuShown(state: NotebookEditorState): boolean {
  if (!state.editable || !state.selecting || state.imageMenuHidden) return false;
  return selectedImage(state) !== null;
}

function selectedLine(state: NotebookEditorState): number | null {
  const sel = shownSelection(state);
  return state.focused && sel ? selectedAtom(pageLines(state.value), sel) : null;
}

const slashStart = (state: NotebookEditorState): Sel | null =>
  state.slash ? caret({ line: state.slash.line, offset: state.slash.offset }) : null;

const anchorAt = (rect: DOMRect | null): Anchor | null =>
  rect ? { getBoundingClientRect: () => rect } : null;

const MARK_KEYS: Record<string, MarkName> = { b: "bold", i: "italic" };
const MARK_REASONS: Record<MarkName, EditorChangeReason> = {
  bold: "format-bold",
  italic: "format-italic",
};

/**
 * The width each key on an image's corner handle asks for, from the width the image is drawn
 * at. Null is the image's own size. Undefined is a step past the narrowest or widest width.
 */
const HANDLE_KEYS = new Map<string, (drawn: number) => number | null | undefined>(
  Object.entries({
    ArrowLeft: (drawn) => steppedImageWidth(drawn, -1) ?? undefined,
    ArrowDown: (drawn) => steppedImageWidth(drawn, -1) ?? undefined,
    ArrowRight: (drawn) => steppedImageWidth(drawn, 1) ?? undefined,
    ArrowUp: (drawn) => steppedImageWidth(drawn, 1) ?? undefined,
    Home: () => MIN_IMAGE_WIDTH,
    End: () => MAX_IMAGE_WIDTH,
    // The same as a double click on the handle.
    Delete: () => null,
    Backspace: () => null,
  }),
);

const isHighSurrogate = (char: string | undefined) => /[\uD800-\uDBFF]/.test(char ?? "");
const isLowSurrogate = (char: string | undefined) => /[\uDC00-\uDFFF]/.test(char ?? "");

type EditorSlot =
  | "root"
  | "content"
  | "image-menu"
  | "slash-menu"
  | "slash-option"
  | "image-handle";
type EditorContext = PrimitiveContext<NotebookEditorOptions, NotebookEditorState, EditorSlot>;
type CommitOptions = { event?: Event; focus?: boolean; keepSelection?: boolean };

function createEditorApi(context: EditorContext) {
  const change = createChange(context);
  const ownCopies = createCopiedLines();
  const copies = () => context.options().copies ?? ownCopies;
  const editable = () => context.store.get().editable;

  // The page and selection as of the last edit. Two key presses can arrive before the
  // state comes back from the app, and the second has to see what the first one did.
  let shown: Block[] = context.store.get().value;
  let lines: Line[] = pageLines(shown);
  let selection: Sel | null = null;
  let typingMarks: NotebookEditorState["typingMarks"] = null;
  let composing: { start: Pos; marks: Marks | null } | null = null;
  let view: EditorView | null = null;
  let toShow: { sel: Sel; focus: boolean } | null = null;
  let drawn: Line[] | null = null;

  const listbox = createListbox(context, {
    key: "highlighted",
    focus: "virtual",
    items: () => SLASH_ITEMS as SlashItem[],
    query: () => context.store.get().slash?.query ?? "",
  });

  // Undo, redo, Card Chat or another window changed the page. This runs once the new
  // lines are drawn, so the selection can go straight back into them.
  context.onOptions((options) => {
    const value = options.value;
    if (value === undefined || value === shown) return;
    const next = pageLines(value);
    const before = selection ? lines[selection.focus.line] : undefined;
    if (selection) selection = remapSel(lines, next, selection);
    shown = value;
    lines = next;
    if (selection && next[selection.focus.line] !== before) {
      typingMarks = null;
      context.store.set({ selection, typingMarks: null, slash: null });
    } else {
      context.store.set({ selection });
    }
    drawn = next;
    if (view && !composing && selection) view.showSelection(selection, false);
  });

  function remember(next: Sel) {
    const moved = !sameSel(selection, next);
    selection = next;
    const state = context.store.get();
    if (moved || !state.selecting) {
      context.store.set({ selection: next, selecting: true, imageMenuHidden: false });
    }
  }

  /** The selection right now: the browser's when it is in the page text, else the last known. */
  function current(): Sel | null {
    const fromView = view?.readSelection();
    if (fromView) remember(trimTrailingLineStart(lines, clampSel(lines, fromView)));
    return selection;
  }

  /** Moves the selection without changing the page. */
  function moveTo(next: Sel) {
    remember(next);
    view?.showSelection(next, true);
  }

  /** Reports an edit. The app draws the new page before this returns. */
  function commit(
    edit: Edit,
    reason: EditorChangeReason,
    { event, focus = true, keepSelection = false }: CommitOptions = {},
  ): boolean {
    if (edit.lines === lines) {
      if (!keepSelection) moveTo(edit.sel);
      return false;
    }
    const before = { shown, lines, selection, toShow };
    const next = assignIds(edit.lines, context.options().newId);
    shown = next;
    lines = next;
    if (!keepSelection) {
      selection = edit.sel;
      toShow = { sel: edit.sel, focus };
    }
    if (!change("value", next, { reason, event })) {
      ({ shown, lines, selection, toShow } = before);
      return false;
    }
    if (!keepSelection) context.store.set({ selection: edit.sel, imageMenuHidden: false });
    return true;
  }

  function setTypingMarks(next: NotebookEditorState["typingMarks"]) {
    if (typingMarks === next) return;
    typingMarks = next;
    context.store.set({ typingMarks: next });
  }

  const typingMarksAt = (pos: Pos): Marks | null =>
    typingMarks && comparePos(typingMarks.at, pos) === 0 ? typingMarks.marks : null;

  function closeSlash() {
    if (context.store.get().slash) context.store.set({ slash: null, highlighted: null });
  }

  /** Opens, updates or closes the slash menu for the text before the caret. */
  function refreshSlash(edit: Edit) {
    const pos = edit.sel.focus;
    const line = edit.lines[pos.line];
    const before =
      isCollapsed(edit.sel) && isRich(line) ? lineChars(line).slice(0, pos.offset) : "";
    const match = /(?:^|\s)\/([A-Za-z0-9]*)$/.exec(before);
    if (!match) {
      closeSlash();
      return;
    }
    const query = match[1]!;
    const open = context.store.get().slash;
    const offset = pos.offset - query.length - 1;
    if (open?.line === pos.line && open.offset === offset && open.query === query) return;
    context.store.set({ slash: { line: pos.line, offset, query } });
    listbox.move("first");
  }

  function typeAt(text: string, target: Sel, marks: Marks | null = null) {
    const typed = isCollapsed(target) ? (marks ?? typingMarksAt(target.focus)) : marks;
    const edit = insertText(lines, target, text, typed);
    setTypingMarks(null);
    const rule = applyInputRule(edit.lines, edit.sel.focus);
    if (rule) {
      closeSlash();
      commit(rule, "input-rule");
      return;
    }
    commit(edit, "type");
    refreshSlash(edit);
  }

  /**
   * Types text over the selection. `reach` is the range the browser would change; with
   * autocorrect and spelling fixes it is a word the caret merely sits in or beside.
   */
  function type(text: string, reach?: Sel | null, replacesReach = false) {
    const target = current();
    if (!editable() || !target || !text) return;
    const range = reach ? clampSel(lines, reach) : null;
    const replaces = range && (replacesReach || (!isCollapsed(range) && isCollapsed(target)));
    typeAt(text, replaces ? range : target);
  }

  function enter(event?: Event) {
    const target = current();
    if (!editable() || !target) return;
    setTypingMarks(null);
    closeSlash();
    commit(splitLine(lines, target), "enter", { event });
  }

  /**
   * Deletes the selection, or from the caret in one direction. `reach` is the range the
   * browser would delete, which covers a whole word or line when the key press asks.
   */
  function deleteText(direction: "backward" | "forward" | null, reach?: Sel | null) {
    const target = current();
    if (!editable() || !target) return;
    setTypingMarks(null);

    let range = target;
    if (isCollapsed(target)) {
      const pos = target.focus;
      const line = lines[pos.line]!;
      const backward = direction === "backward";
      const forward = direction === "forward";
      const besideAtom =
        isAtom(line) && ((backward && pos.offset === 1) || (forward && pos.offset === 0));
      if (besideAtom) {
        moveTo(atomSel(pos.line));
        return;
      }
      if (backward && pos.offset === 0) {
        commit(backspaceAtLineStart(lines, pos), "delete-line");
        return;
      }
      if (forward && pos.offset === lineLength(line)) {
        commit(deleteAtLineEnd(lines, pos), "delete-line");
        return;
      }
      if (reach && !isCollapsed(reach)) {
        range = clampSel(lines, reach);
      } else if (direction && isText(line)) {
        const text = lineChars(line);
        const first = backward ? pos.offset - 2 : pos.offset;
        const step = isHighSurrogate(text[first]) && isLowSurrogate(text[first + 1]) ? 2 : 1;
        range = {
          anchor: { line: pos.line, offset: pos.offset + (backward ? -step : step) },
          focus: pos,
        };
      } else {
        return;
      }
    }
    const edit = deleteRange(lines, range.anchor, range.focus);
    // Removing a line break, divider or image is its own undo step; deleted characters
    // are saved together with the typing around them.
    const wholeLines =
      range.anchor.line !== range.focus.line || selectedAtom(lines, range) !== null;
    commit(edit, wholeLines ? "delete-line" : "delete");
    refreshSlash(edit);
  }

  function toggleMarkAt(mark: MarkName, event?: Event) {
    const target = current();
    if (!editable() || !target) return;
    if (!isCollapsed(target)) {
      commit(toggleMark(lines, target, mark), MARK_REASONS[mark], { event });
      return;
    }
    const line = lines[target.focus.line];
    if (!isRich(line)) return;
    const marks: Marks = {
      ...(typingMarksAt(target.focus) ?? marksAt(line.inlines, target.focus.offset)),
    };
    if (marks[mark]) delete marks[mark];
    else marks[mark] = true;
    setTypingMarks({ at: target.focus, marks });
    moveTo(target);
  }

  function setBlock(kind: BlockTargetKind, event?: Event) {
    if (!editable()) return;
    const target = current() ?? caret(endOfDoc(lines));
    closeSlash();
    commit(setLineKind(lines, target, kind), "set-block", { event });
  }

  function chooseSlash(kind: BlockTargetKind, event?: Event) {
    const open = context.store.get().slash;
    if (!editable() || !open) return;
    const from = { line: open.line, offset: open.offset };
    const to = { line: open.line, offset: open.offset + 1 + open.query.length };
    const cleaned = deleteRange(lines, from, to);
    closeSlash();
    commit(setLineKind(cleaned.lines, cleaned.sel, kind), "slash-command", { event });
  }

  function openLink() {
    if (!editable()) return;
    const target = current() ?? caret(endOfDoc(lines));
    closeSlash();
    context.store.set({
      link: { sel: target, href: activeFormat(lines, target).href ?? "" },
    });
  }

  function closeLink(restoreFocus = true) {
    const open = context.store.get().link;
    if (!open) return;
    context.store.set({ link: null });
    if (restoreFocus) view?.showSelection(clampSel(lines, open.sel), true);
  }

  function applyLink(href: string | null, event?: Event) {
    const open = context.store.get().link;
    if (!editable() || !open) return;
    const target = clampSel(lines, open.sel);
    context.store.set({ link: null });
    commit(setLink(lines, target, href), href ? "add-link" : "remove-link", { event });
  }

  /** The selected text for the clipboard, with the name of the lines kept for pasting. */
  function copy(cut = false): { text: string; name: string } | null {
    const target = current();
    if (!target || isCollapsed(target)) return null;
    const copied = sliceLines(lines, target);
    const { from, to } = selRange(target);
    const line = lines[from.line]!;
    // Part of a code block is only text. Pasted into a sentence it should not start a
    // code block of its own.
    const partOfCode =
      isCode(line) && from.line === to.line && to.offset - from.offset < lineLength(line);
    const title = context.options().pageTitle ?? (() => "");
    const result = {
      text: linesToPlainText(copied, title),
      name: partOfCode ? "" : copies().hold(copied),
    };
    if (cut && editable()) commit(deleteRange(lines, target.anchor, target.focus), "cut");
    return result;
  }

  async function pasteImages(images: readonly File[]) {
    const store = context.options().onPasteImage;
    if (!store) return;
    for (const file of images) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!(await store(bytes, file.type as CanvasImageMime))) break;
    }
  }

  /**
   * Pastes what the clipboard holds: lines copied in this notebook as they were, else
   * plain text, else a picture. Text and a picture are never pasted together.
   */
  function paste(data: { text: string; name: string; images: readonly File[] }) {
    if (!editable()) return;
    const target = current() ?? caret(endOfDoc(lines));
    const kept = data.name ? copies().take(data.name) : null;
    if (kept) {
      const hasImage = context.options().hasImage ?? (() => true);
      const usable = kept.filter((line) => line.kind !== "image" || hasImage(line.imageId));
      if (!usable.length) return;
      setTypingMarks(null);
      commit(insertLines(lines, target, usable), "paste-lines");
      return;
    }
    // A picture is pasted only when no text comes with it, so cells copied from a
    // spreadsheet paste as text.
    if (data.images.length > 0 && !data.text) {
      void pasteImages(data.images);
      return;
    }
    // Text pasted into a code block keeps its line breaks.
    if (isCode(lines[selRange(target).from.line])) {
      if (data.text) commit(insertText(lines, target, data.text), "paste-text");
      return;
    }
    const pasted = plainTextToLines(data.text);
    if (!pasted.length) return;
    setTypingMarks(null);
    commit(insertLines(lines, target, pasted), "paste-text");
  }

  /** Puts a stored image at the caret. Focus stays where the person left it. */
  function insertImageAt(imageId: string): boolean {
    if (!editable()) return false;
    const at = clampSel(lines, selection ?? caret(endOfDoc(lines))).focus;
    return commit(insertImage(lines, at, imageId), "insert-image", { focus: false });
  }

  function insertPageLinkAt(pageId: string, pos?: Pos | null): boolean {
    const known = context.options().hasPage ?? (() => true);
    if (!editable() || !pageId || !known(pageId)) return false;
    const at = pos ?? selection?.focus ?? endOfDoc(lines);
    return commit(insertPageLink(lines, at, pageId), "insert-page-link");
  }

  function removeBlock(index: number, event?: Event) {
    const line = lines[index];
    if (!editable() || !isAtom(line)) return;
    const reason = line.kind === "image" ? "remove-image" : "remove-divider";
    commit(removeLine(lines, index), reason, { event });
  }

  function setCaption(index: number, caption: string) {
    if (!editable()) return;
    // The caret is in the caption field, so the selection in the page text stays put.
    const next = setImageCaption(lines, index, caption);
    commit({ lines: next, sel: caret(endOfDoc(next)) }, "edit-caption", {
      keepSelection: true,
    });
  }

  function setImageLayoutAt(index: number, layout: ImageLayout, event?: Event) {
    if (!editable()) return;
    const next = setImageLayout(lines, index, layout);
    const reason = layout.width !== undefined ? "resize-image" : "float-image";
    // Focus stays on the button that was pressed, so it can be pressed again.
    commit({ lines: next, sel: atomSel(index) }, reason, { event, focus: false });
  }

  /** A key pressed while an image's corner handle has focus. */
  function imageHandleKey(event: KeyboardEvent, index: number) {
    const line = lines[index];
    const widthFor = HANDLE_KEYS.get(event.key);
    if (line?.kind !== "image" || !widthFor) return;
    event.preventDefault();
    const width = widthFor(line.width ?? view?.widthOf(index) ?? MAX_IMAGE_WIDTH);
    if (width !== undefined && width !== (line.width ?? null))
      setImageLayoutAt(index, { width }, event);
  }

  let stopResize: (() => void) | undefined;
  context.onDestroy(() => stopResize?.());

  /** A press on an image's corner handle. Dragging it sets the image's width. */
  function startImageResize(event: PointerEvent, handle: HTMLElement, index: number) {
    const line = lines[index];
    if (!editable() || event.button !== 0 || line?.kind !== "image") return;
    // The press must not move the caret or start selecting text.
    event.preventDefault();
    stopResize?.();
    moveTo(atomSel(index));
    // A floated image keeps the edge at its side of the page; the other edge follows.
    const edge = line.float === "right" ? "left" : "right";
    stopResize = bindDrag(handle, event, {
      threshold: dragThreshold,
      cancelOnEscape: true,
      onMove: ({ x }) => {
        const width = view?.widthOf(index, { edge, clientX: x });
        if (width == null) return;
        context.store.set({ resizing: { line: index, width: clampImageWidth(width) } });
      },
      onEnd: (endEvent, canceled) => {
        const draft = context.store.get().resizing;
        if (!canceled && draft) setImageLayoutAt(draft.line, { width: draft.width }, endEvent);
        context.store.set({ resizing: null });
      },
    });
  }

  /** Arrow keys beside a divider or image, which the browser cannot put a caret on. */
  function arrow(event: KeyboardEvent): boolean {
    const back = event.key === "ArrowLeft" || event.key === "ArrowUp";
    const forth = event.key === "ArrowRight" || event.key === "ArrowDown";
    if (!back && !forth) return false;
    const target = current();
    if (!target) return false;

    const atom = selectedAtom(lines, target);
    if (atom !== null) {
      const index = atom + (back ? -1 : 1);
      const line = lines[index];
      if (line) {
        moveTo(
          isAtom(line)
            ? atomSel(index)
            : caret({ line: index, offset: back ? lineLength(line) : 0 }),
        );
      } else if (forth) {
        const next = [...lines, emptyParagraph()];
        commit({ lines: next, sel: caret({ line: next.length - 1, offset: 0 }) }, "enter");
      }
      return true;
    }
    if (!isCollapsed(target)) return false;
    const pos = target.focus;
    const atEnd = pos.offset === lineLength(lines[pos.line]!);
    if (event.key === "ArrowRight" && atEnd && isAtom(lines[pos.line + 1])) {
      moveTo(atomSel(pos.line + 1));
      return true;
    }
    if (event.key === "ArrowLeft" && pos.offset === 0 && isAtom(lines[pos.line - 1])) {
      moveTo(atomSel(pos.line - 1));
      return true;
    }
    return false;
  }

  function slashKey(event: KeyboardEvent): boolean {
    const state = context.store.get();
    if (!state.slash) return false;
    if (event.key === "Enter" && state.highlighted !== null) {
      chooseSlash(state.highlighted as BlockTargetKind, event);
      return true;
    }
    if (event.key === "Escape") {
      event.stopPropagation();
      closeSlash();
      return true;
    }
    return listbox.keydown(event) !== undefined;
  }

  function keydown(event: KeyboardEvent) {
    if (!editable() || isComposing(event)) return;
    if (slashKey(event)) {
      event.preventDefault();
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      const mark = MARK_KEYS[key];
      if (mark) {
        event.preventDefault();
        toggleMarkAt(mark, event);
        return;
      }
      if (key === "k") {
        event.preventDefault();
        openLink();
        return;
      }
    }
    if (event.key === "Enter") {
      event.preventDefault();
      enter(event);
      return;
    }
    if (event.key === "Tab" && !mod && !event.altKey) {
      const target = current();
      // Tab indents inside a code block; everywhere else it moves focus as usual.
      if (target && isCode(lines[target.focus.line])) {
        event.preventDefault();
        if (!event.shiftKey) typeAt("  ", target);
      }
      return;
    }
    if (!event.shiftKey && !mod && !event.altKey && arrow(event)) event.preventDefault();
  }

  return {
    listbox,
    keydown,
    type,
    enter,
    deleteText,
    toggleMark: toggleMarkAt,
    setBlock,
    chooseSlash,
    openLink,
    closeLink,
    applyLink,
    copy,
    paste,
    insertImage: insertImageAt,
    insertPageLink: insertPageLinkAt,
    removeBlock,
    setCaption,
    setImageLayout: setImageLayoutAt,
    imageHandleKey,
    startImageResize,
    selectBlock: (index: number) => moveTo(atomSel(index)),
    focusStart: () => moveTo(caret({ line: 0, offset: 0 })),
    step: (direction: "undo" | "redo") => context.options().onStep?.(direction),
    openPage: (pageId: string) => context.options().onNavigatePage?.(pageId),
    openExternalLink: (href: string) => context.options().onOpenLink?.(href),

    /** Closes the topmost open menu. Answers whether there was one. */
    closePopups(): boolean {
      const state = context.store.get();
      if (state.link) {
        closeLink();
        return true;
      }
      if (state.slash) {
        closeSlash();
        return true;
      }
      if (imageMenuShown(state)) {
        context.store.set({ imageMenuHidden: true });
        // Focus may be on one of the menu's buttons, which is about to go away.
        if (selection) view?.showSelection(selection, true);
        return true;
      }
      return false;
    },

    /** The browser's selection moved. `next` is null when it left the page text. */
    select(next: Sel | null) {
      if (composing) return;
      if (!next) {
        if (context.store.get().selecting) context.store.set({ selecting: false });
        return;
      }
      const sel = trimTrailingLineStart(lines, clampSel(lines, next));
      remember(sel);
      if (typingMarks && !(isCollapsed(sel) && comparePos(typingMarks.at, sel.focus) === 0)) {
        setTypingMarks(null);
      }
      const open = context.store.get().slash;
      if (!open) return;
      const { line, offset } = sel.focus;
      const inQuery =
        isCollapsed(sel) &&
        line === open.line &&
        offset > open.offset &&
        offset <= open.offset + 1 + open.query.length;
      if (!inQuery) closeSlash();
    },

    setFocused(focused: boolean) {
      if (context.store.get().focused !== focused) context.store.set({ focused });
    },

    /** An input method starts writing. It needs a caret in text to write at. */
    startComposition() {
      const target = current();
      if (!editable() || !target) return;
      if (!isCollapsed(target) || isAtom(lines[target.focus.line])) {
        commit(insertText(lines, target, ""), "type");
      }
      const start = selection!.focus;
      composing = { start, marks: typingMarksAt(start) };
      context.store.set({ composing: start.line });
    },

    /** The input method is done. `text` is what it wrote, which the browser drew itself. */
    endComposition(text: string) {
      const done = composing;
      if (!done) return;
      composing = null;
      view?.redrawLine(done.start.line);
      context.store.set({ composing: null });
      if (text) typeAt(text, caret(done.start), done.marks);
      else moveTo(caret(done.start));
    },

    isComposing: () => composing !== null,

    /** Whether a drag is a sidebar page. `named` says the drag itself carries a page. */
    acceptsPageDrop: (named: boolean) => editable() && (named || context.store.get().dragging),

    /** A sidebar page is dragged over the text. */
    dragOver(clientX: number, clientY: number) {
      const pos = view?.posAt(clientX, clientY, lines) ?? null;
      const drop = context.store.get().drop;
      const same = pos && drop ? comparePos(pos, drop) === 0 : pos === drop;
      if (!same) context.store.set({ drop: pos });
    },

    dragLeave() {
      if (context.store.get().drop) context.store.set({ drop: null });
    },

    /** Drops a sidebar page into the text as a link to it. */
    dropPage(pageId: string, clientX: number, clientY: number) {
      const pos = view?.posAt(clientX, clientY, lines) ?? context.store.get().drop;
      context.store.set({ drop: null });
      context.options().onEndDragPage?.();
      insertPageLinkAt(pageId || (context.options().draggingPageId ?? ""), pos);
    },

    /** Where a part of the text is drawn, for placing a menu beside it. */
    rectOf: (sel: Sel | null): DOMRect | null =>
      sel && view ? view.rectOf(clampSel(lines, sel)) : null,

    attach(next: EditorView): () => void {
      view = next;
      return () => {
        if (view === next) view = null;
      };
    },

    /**
     * The page was drawn. Drawing replaces the nodes the browser's selection pointed at,
     * so the selection is put back from the model.
     */
    afterDraw() {
      // Moving the selection while text is being composed would cancel the composition.
      if (!view || composing) return;
      const pending = toShow;
      const changed = drawn !== lines;
      drawn = lines;
      toShow = null;
      if (pending) view.showSelection(pending.sel, pending.focus);
      else if (changed && selection) view.showSelection(clampSel(lines, selection), false);
    },
  };
}

export type NotebookEditorApi = ReturnType<typeof createEditorApi>;

export const notebookEditor = definePrimitive({
  name: "notebook-editor",
  options: {
    value: "value",
    defaultValue: "value",
    onValueChange: "callback",
    editable: "boolean",
    newId: "action",
    copies: "value",
    draggingPageId: "string",
    pageTitle: "action",
    hasPage: "action",
    hasImage: "action",
    onPasteImage: "action",
    onStep: "callback",
    onNavigatePage: "callback",
    onOpenLink: "callback",
    onEndDragPage: "callback",
  },
  state: (options: NotebookEditorOptions): NotebookEditorState => ({
    value: options.value ?? options.defaultValue ?? [],
    selection: null,
    selecting: false,
    focused: false,
    typingMarks: null,
    composing: null,
    slash: null,
    highlighted: null,
    link: null,
    imageMenuHidden: false,
    drop: null,
    resizing: null,
    ...optionFields(options),
  }),
  sync: (options) => {
    const patch: Partial<NotebookEditorState> = optionFields(options);
    if (options.value !== undefined) patch.value = options.value;
    return patch;
  },
  api: createEditorApi,
  slots: (slot) => ({
    root: slot<
      {},
      {
        format: ActiveFormatState;
        link: NotebookEditorState["link"];
        drop: Pos | null;
      }
    >({
      state: (state) => ({ format: formatOf(state), link: state.link, drop: state.drop }),
      bind: (el, { api }) => bindPageDrop(el, api),
    }),
    content: slot<
      {},
      {
        lines: Line[];
        composing: number | null;
        selected: number | null;
        editable: boolean;
        resizing: NotebookEditorState["resizing"];
      }
    >({
      role: "textbox",
      focus: "tab-stop",
      state: (state) => ({
        lines: pageLines(state.value),
        composing: state.composing,
        selected: selectedLine(state),
        editable: state.editable,
        resizing: state.resizing,
      }),
      attrs: (state, { id, api }) => ({
        tabindex: "0",
        contenteditable: state.editable ? "true" : "false",
        "aria-multiline": "true",
        "aria-readonly": String(!state.editable),
        "aria-controls": state.slash ? `${id}-slash` : undefined,
        "aria-activedescendant": state.slash ? api.listbox.activeId(state) : undefined,
      }),
      bind: (el, { api }) => bindPageText(el, api),
    }),
    "image-menu": slot<{}, { image: SelectedImage | null }>({
      present: (state) => imageMenuShown(state),
      state: (state) => ({ image: selectedImage(state) }),
      bind: (el, { api, store }) =>
        position(() => anchorAt(api.rectOf(store.get().selection)), el, {
          side: "top",
          align: "center",
          sideOffset: 8,
        }),
      // A press on the menu must not take the selection away from the image.
      on: { mousedown: (event) => event.preventDefault() },
    }),
    "slash-menu": slot<{}, { items: SlashItem[] }>({
      role: "listbox",
      keys: { none: "The page text has focus and handles them." },
      present: (state) => state.editable && state.slash !== null,
      state: (_state, { api }) => ({ items: api.listbox.items() as SlashItem[] }),
      attrs: (_state, { id }) => ({ id: `${id}-slash` }),
      on: { mousedown: (event) => event.preventDefault() },
      bind: (el, { api, store }) =>
        position(() => anchorAt(api.rectOf(slashStart(store.get()))), el, {
          side: "bottom",
          align: "start",
          sideOffset: 4,
        }),
    }),
    "slash-option": slot<{ value: string }>({
      role: "option",
      focus: "active-descendant",
      props: { value: "string" },
      attrs: (state, part) => ({
        ...part.api.listbox.attrs(state, part),
        "aria-selected": String(state.highlighted === part.key),
      }),
      press: ({ key, api }, event) => api.chooseSlash(key as BlockTargetKind, event),
      on: {
        pointermove: (event, { key, api }) => api.listbox.highlight(key, { event }),
      },
      bind: (el, part) => part.api.listbox.bind(el, part),
    }),
    // An image's corner. A drag sizes the image, a double click gives it back its own size.
    "image-handle": slot<{ value: string }>({
      role: "slider",
      focus: "tab-stop",
      keys: [...HANDLE_KEYS.keys()],
      props: { value: "string" },
      attrs: (state, { key }) => {
        const line = pageLines(state.value)[Number(key)];
        const width = line?.kind === "image" ? line.width : undefined;
        return {
          tabindex: "0",
          "aria-label": "Image width",
          "aria-valuemin": String(MIN_IMAGE_WIDTH),
          "aria-valuemax": String(MAX_IMAGE_WIDTH),
          "aria-valuenow": String(width ?? MAX_IMAGE_WIDTH),
          "aria-valuetext": width === undefined ? "Own size" : `${width}%`,
          style: "touch-action:none",
        };
      },
      on: {
        // A press sizes the image and leaves focus in the text. Tab is how focus gets here.
        mousedown: (event) => event.preventDefault(),
        pointerdown: (event, { key, el, api }) => api.startImageResize(event, el!, Number(key)),
        dblclick: (event, { key, api }) => api.setImageLayout(Number(key), { width: null }, event),
        keydown: (event, { key, api }) => api.imageHandleKey(event, Number(key)),
      },
    }),
  }),
  agent: {
    actions: [
      "type",
      "enter",
      "toggleMark",
      "setBlock",
      "applyLink",
      "insertPageLink",
      "removeBlock",
      "setCaption",
      "setImageLayout",
    ],
  },
});

/** How each kind of change is saved: the name of its undo step, and whether it waits. */
export const CHANGE_STEPS: Record<EditorChangeReason, { label: string; immediate: boolean }> = {
  type: { label: "Edit page", immediate: false },
  delete: { label: "Edit page", immediate: false },
  "delete-line": { label: "Edit page", immediate: true },
  enter: { label: "Edit page", immediate: true },
  "input-rule": { label: "Format block", immediate: true },
  "format-bold": { label: "Format bold", immediate: true },
  "format-italic": { label: "Format italic", immediate: true },
  "set-block": { label: "Format block", immediate: true },
  "slash-command": { label: "Insert block", immediate: true },
  "add-link": { label: "Add link", immediate: true },
  "remove-link": { label: "Remove link", immediate: true },
  cut: { label: "Cut", immediate: true },
  "paste-text": { label: "Paste text", immediate: true },
  "paste-lines": { label: "Paste", immediate: true },
  "insert-image": { label: "Paste image", immediate: false },
  "insert-page-link": { label: "Insert page link", immediate: true },
  "remove-divider": { label: "Remove divider", immediate: true },
  "remove-image": { label: "Remove image", immediate: true },
  "edit-caption": { label: "Edit caption", immediate: false },
  "resize-image": { label: "Resize image", immediate: true },
  "float-image": { label: "Move image", immediate: true },
};
