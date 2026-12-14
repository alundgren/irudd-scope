import type { NotebookEditorApi } from "./editor.ts";
import { NOTEBOOK_COPY_MIME, extractClipboardImages } from "./clipboard.ts";
import {
  caretRect,
  domPointToPos,
  forgetLine,
  isControl,
  lineElement,
  lineWidth,
  posFromPoint,
  readSelection,
  selectionRect,
  writeSelection,
} from "./dom.ts";
import type { Sel } from "./lines.ts";

/**
 * The only code that knows the page is a `contentEditable` element. It turns what the
 * browser reports into edits on the editor, and puts the editor's selection back into the
 * browser. The browser never changes the text itself: every `beforeinput` is cancelled.
 * Text written through an input method is the one exception, because the browser has to
 * draw it while it is being composed; the editor adds it when the composition ends.
 */

export const NOTEBOOK_PAGE_DRAG_MIME = "application/x-scope-notebook-page";

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return null;
}

function listen<K extends keyof HTMLElementEventMap>(
  el: HTMLElement | Document,
  type: K,
  handler: (event: HTMLElementEventMap[K]) => void,
): () => void {
  el.addEventListener(type, handler as EventListener);
  return () => el.removeEventListener(type, handler as EventListener);
}

export function bindPageText(root: HTMLElement, api: NotebookEditorApi): () => void {
  const doc = root.ownerDocument;
  let scroller: HTMLElement | null | undefined;

  const scrollToCaret = (sel: Sel) => {
    if (scroller === undefined) scroller = scrollParent(root);
    const rect = caretRect(root, sel.focus);
    if (!scroller || !rect || rect.height === 0) return;
    const box = scroller.getBoundingClientRect();
    const margin = 24;
    if (rect.bottom > box.bottom - margin)
      scroller.scrollTop += rect.bottom - (box.bottom - margin);
    else if (rect.top < box.top + margin) scroller.scrollTop -= box.top + margin - rect.top;
  };

  const detach = api.attach({
    readSelection: () => readSelection(root),
    showSelection: (sel, focus) => {
      if (focus && doc.activeElement !== root) root.focus({ preventScroll: true });
      if (doc.activeElement !== root) return;
      writeSelection(root, sel);
      scrollToCaret(sel);
    },
    redrawLine: (line) => {
      const el = lineElement(root, line);
      if (el) forgetLine(el);
    },
    posAt: (clientX, clientY, lines) => posFromPoint(root, lines, clientX, clientY),
    rectOf: (sel) => selectionRect(root, sel),
    widthOf: (line, dragged) => lineWidth(root, line, dragged),
  });

  /** The range the browser wants to change, which can differ from the selection. */
  const reach = (event: InputEvent): Sel | null => {
    const range = event.getTargetRanges?.()[0];
    if (!range) return null;
    const anchor = domPointToPos(root, range.startContainer, range.startOffset);
    const focus = range.collapsed
      ? anchor
      : domPointToPos(root, range.endContainer, range.endOffset, true);
    return anchor && focus ? { anchor, focus } : null;
  };

  const beforeInput = (event: InputEvent) => {
    if (isControl(event.target)) return;
    // Composed text is drawn by the browser and added when the composition ends.
    if (event.isComposing || api.isComposing() || event.inputType.includes("Composition")) return;
    event.preventDefault();
    const type = event.inputType;
    if (type === "historyUndo" || type === "historyRedo") {
      api.step(type === "historyUndo" ? "undo" : "redo");
    } else if (type === "insertText" || type === "insertReplacementText") {
      const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
      api.type(text, reach(event), type === "insertReplacementText");
    } else if (type === "insertParagraph" || type === "insertLineBreak") {
      api.enter(event);
    } else if (type.startsWith("delete")) {
      const direction = type.endsWith("Backward")
        ? "backward"
        : type.endsWith("Forward")
          ? "forward"
          : null;
      api.deleteText(direction, reach(event));
    } else if (type === "formatBold") {
      api.toggleMark("bold", event);
    } else if (type === "formatItalic") {
      api.toggleMark("italic", event);
    }
    // Every other input type, such as a text drop or underline, is left out on purpose.
  };

  const copyOrCut = (event: ClipboardEvent, cut: boolean) => {
    if (isControl(event.target)) return;
    const copied = api.copy(cut);
    if (!copied || !event.clipboardData) return;
    event.clipboardData.setData("text/plain", copied.text);
    if (copied.name) event.clipboardData.setData(NOTEBOOK_COPY_MIME, copied.name);
    event.preventDefault();
  };

  const paste = (event: ClipboardEvent) => {
    if (isControl(event.target)) return;
    event.preventDefault();
    const data = event.clipboardData;
    if (!data) return;
    api.paste({
      text: data.getData("text/plain"),
      name: data.getData(NOTEBOOK_COPY_MIME),
      images: extractClipboardImages(data),
    });
  };

  const click = (event: MouseEvent) => {
    const target = event.target as Element;
    const chip = target.closest<HTMLElement>("[data-page-link]");
    if (chip?.dataset.pageLink && chip.dataset.missing !== "true") {
      event.preventDefault();
      api.openPage(chip.dataset.pageLink);
      return;
    }
    const link = target.closest<HTMLAnchorElement>("a.nb-ext-link");
    if (link?.href) {
      event.preventDefault();
      api.openExternalLink(link.href);
    }
  };

  const stops = [
    detach,
    // React's onBeforeInput is not the browser's `beforeinput`, so these listen directly.
    listen(root, "beforeinput", beforeInput),
    listen(root, "compositionstart", () => api.startComposition()),
    listen(root, "compositionend", (event) => api.endComposition(event.data)),
    listen(doc, "selectionchange", () => api.select(readSelection(root))),
    listen(root, "focusin", () => api.setFocused(true)),
    listen(root, "focusout", () => api.setFocused(false)),
    listen(root, "keydown", (event) => {
      if (!isControl(event.target)) api.keydown(event);
    }),
    listen(root, "copy", (event) => copyOrCut(event, false)),
    listen(root, "cut", (event) => copyOrCut(event, true)),
    listen(root, "paste", paste),
    listen(root, "click", click),
    // Text and images are not dragged around inside the page.
    listen(root, "dragstart", (event) => event.preventDefault()),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

/** Lets a page dragged from the sidebar be dropped into the text as a link. */
export function bindPageDrop(el: HTMLElement, api: NotebookEditorApi): () => void {
  const isPageDrag = (event: DragEvent) =>
    api.acceptsPageDrop(
      Array.from(event.dataTransfer?.types ?? []).includes(NOTEBOOK_PAGE_DRAG_MIME),
    );

  const stops = [
    listen(el, "dragover", (event) => {
      event.preventDefault();
      if (!isPageDrag(event)) return;
      if (event.dataTransfer) event.dataTransfer.dropEffect = "link";
      api.dragOver(event.clientX, event.clientY);
    }),
    listen(el, "dragleave", (event) => {
      if (!el.contains(event.relatedTarget as Node | null)) api.dragLeave();
    }),
    listen(el, "drop", (event) => {
      event.preventDefault();
      if (!isPageDrag(event)) return;
      const pageId = event.dataTransfer?.getData(NOTEBOOK_PAGE_DRAG_MIME) ?? "";
      api.dropPage(pageId, event.clientX, event.clientY);
    }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
