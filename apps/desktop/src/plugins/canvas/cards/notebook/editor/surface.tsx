"use client";

import { usePart, usePrimitive } from "@ui-sdk/react/primitive";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { Maximize2, Trash2 } from "lucide-react";
import { HintButton } from "../../../hint-button.tsx";
import type { CanvasImageMime, CardContent } from "../../../contract.ts";
import type { ImageRecord, PageRecord } from "../contract.ts";
import type { Block } from "../blocks.ts";
import type { LightboxImage } from "../lightbox.tsx";
import type { CopiedLines } from "./clipboard.ts";
import { EditorApiContext, useEditorApi } from "./api-context.ts";
import type { ActiveFormatState, BlockTargetKind } from "./commands.ts";
import { fillLine, isControl, type ResolvePageTitle } from "./dom.ts";
import { CHANGE_STEPS, notebookEditor, type MarkName } from "./editor.ts";
import {
  caret,
  isText,
  lineLength,
  type ImageLine,
  type Line,
  type Pos,
  type TextLine,
} from "./lines.ts";
import { NotebookBubbleMenu, NotebookLinkPopover, NotebookSlashMenu } from "./menus.tsx";

export { NOTEBOOK_PAGE_DRAG_MIME } from "./binding.ts";

/**
 * Draws the Notebook page editor. Everything shown comes from the editor's state in
 * `editor.ts`; nothing here reads the text back from the page. The whole page is one
 * editable element, so a selection can cross lines, lists and images.
 */

export type NotebookEditorHandle = {
  toggleMark: (mark: MarkName) => void;
  setBlock: (kind: BlockTargetKind) => void;
  openLinkPopover: () => void;
  closePopovers: () => boolean;
  focusStart: () => void;
  /** Puts a stored image at the caret. Answers false when the page cannot take it. */
  insertImage: (imageId: string) => boolean;
};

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
  composing,
}: {
  line: TextLine;
  index: number;
  placeholder: string | undefined;
  resolvePageTitle: ResolvePageTitle;
  composing: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    // The browser is drawing composed text in this line; redrawing it would cancel that.
    if (!composing && ref.current) fillLine(ref.current, line, resolvePageTitle);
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

function DividerView({
  index,
  selected,
  editable,
}: {
  index: number;
  selected: boolean;
  editable: boolean;
}) {
  const api = useEditorApi();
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
        api.selectBlock(index);
      }}
    >
      <hr className="nb-divider" />
      {editable && (
        <HintButton
          size="icon-xs"
          variant="ghost"
          hint="Remove divider"
          onClick={() => api.removeBlock(index)}
        >
          <Trash2 />
        </HintButton>
      )}
    </div>
  );
}

/** The corner of an image that is dragged to make it wider or narrower. */
function ResizeHandle({ index }: { index: number }) {
  return usePart(
    notebookEditor,
    "image-handle",
    { value: String(index) },
    { className: "nb-editor-img-resize" },
    "span",
  );
}

function ImageView({
  line,
  index,
  selected,
  editable,
  draftWidth,
  record,
  src,
  onOpenLightbox,
}: {
  line: ImageLine;
  index: number;
  selected: boolean;
  editable: boolean;
  /** The width under the pointer while the corner is dragged. */
  draftWidth: number | undefined;
  record: ImageRecord | undefined;
  src: string | undefined;
  onOpenLightbox: (img: LightboxImage) => void;
}) {
  const api = useEditorApi();
  const width = draftWidth ?? line.width;
  return (
    <figure
      className="nb-editor-figure"
      contentEditable={false}
      data-line={index}
      data-atom=""
      data-selected={selected ? "true" : undefined}
      data-float={line.float}
      data-sized={width === undefined ? undefined : ""}
      data-resizing={draftWidth === undefined ? undefined : ""}
      style={width === undefined ? undefined : { width: `${width}%` }}
      onMouseDown={(event: MouseEvent<HTMLElement>) => {
        if (isControl(event.target)) return;
        event.preventDefault();
        api.selectBlock(index);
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
            onDoubleClick={() => onOpenLightbox({ src, caption: line.caption })}
          />
        ) : (
          <div className="nb-read-img-placeholder" role="status">
            {record ? "Loading image…" : "Missing image"}
          </div>
        )}
        <div className="nb-editor-img-actions fm-dark">
          {src && (
            <HintButton
              size="icon-xs"
              hint="Inspect image"
              onClick={() => onOpenLightbox({ src, caption: line.caption })}
            >
              <Maximize2 />
            </HintButton>
          )}
          {editable && (
            <HintButton size="icon-xs" hint="Remove image" onClick={() => api.removeBlock(index)}>
              <Trash2 />
            </HintButton>
          )}
        </div>
        {editable && src && <ResizeHandle index={index} />}
      </div>
      <input
        type="text"
        className="nb-editor-caption"
        placeholder="Add caption…"
        aria-label="Image caption"
        value={line.caption}
        readOnly={!editable}
        onChange={(event) => api.setCaption(index, event.target.value)}
      />
    </figure>
  );
}

/** Drawing replaces the nodes the browser's selection pointed at; the editor puts it back. */
function AfterDraw() {
  const api = useEditorApi();
  useLayoutEffect(() => api.afterDraw());
  return null;
}

type PageTextState = {
  lines: Line[];
  composing: number | null;
  selected: number | null;
  editable: boolean;
  resizing: { line: number; width: number } | null;
};

type Pictures = {
  content: CardContent;
  blobUrls: Record<string, string>;
  onOpenLightbox: (img: LightboxImage) => void;
};

function drawLines(
  { lines, composing, selected, editable, resizing }: PageTextState,
  resolvePageTitle: ResolvePageTitle,
  { content, blobUrls, onOpenLightbox }: Pictures,
): ReactNode[] {
  const firstLinePlaceholder =
    lines.length === 1 ? "Write, type / for blocks, or paste an image…" : undefined;

  const drawLine = (line: Line, index: number): ReactNode => {
    // A line an edit has not named yet is the page's only line, so its index is its key.
    const key = line.id ?? `new-${index}`;
    if (isText(line)) {
      return (
        <TextLineView
          key={key}
          line={line}
          index={index}
          placeholder={
            line.kind === "paragraph" ? firstLinePlaceholder : LINE_PLACEHOLDERS[line.kind]
          }
          resolvePageTitle={resolvePageTitle}
          composing={composing === index}
        />
      );
    }
    if (line.kind === "divider") {
      return (
        <DividerView key={key} index={index} selected={selected === index} editable={editable} />
      );
    }
    const stored = content[line.imageId];
    const record = stored?.type === "image" ? (stored as ImageRecord) : undefined;
    return (
      <ImageView
        key={key}
        line={line}
        index={index}
        selected={selected === index}
        editable={editable}
        draftWidth={resizing?.line === index ? resizing.width : undefined}
        record={record}
        src={record ? blobUrls[record.blobId] : undefined}
        onOpenLightbox={onOpenLightbox}
      />
    );
  };

  const drawn: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (line.kind !== "bullet" && line.kind !== "ordered") {
      drawn.push(drawLine(line, i));
      i++;
      continue;
    }
    const start = i;
    const items: ReactNode[] = [];
    while (i < lines.length && lines[i]!.kind === line.kind) {
      items.push(drawLine(lines[i]!, i));
      i++;
    }
    const key = `list-${line.id ?? start}`;
    drawn.push(
      line.kind === "bullet" ? (
        <ul key={key} className="nb-ul">
          {items}
        </ul>
      ) : (
        <ol key={key} className="nb-ol">
          {items}
        </ol>
      ),
    );
  }
  return drawn;
}

function PageText({
  resolvePageTitle,
  pictures,
}: {
  resolvePageTitle: ResolvePageTitle;
  pictures: Pictures;
}) {
  return usePart(
    notebookEditor,
    "content",
    {},
    {
      className: "nb-editor-content",
      "aria-label": "Page text",
      suppressContentEditableWarning: true,
      children: (state: PageTextState) => (
        <>
          {drawLines(state, resolvePageTitle, pictures)}
          <AfterDraw />
        </>
      ),
    },
    "div",
  );
}

/** The mark where a page dragged from the sidebar will land as a link. */
function DropCaret({
  at,
  title,
  surface,
}: {
  at: Pos;
  title: string;
  surface: RefObject<HTMLDivElement | null>;
}) {
  const api = useEditorApi();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const box = surface.current?.getBoundingClientRect();
    if (!el || !box) return;
    const rect = api.rectOf(caret(at));
    el.style.left = `${Math.max(0, (rect?.left ?? box.left) - box.left)}px`;
    el.style.top = `${Math.max(0, (rect?.top ?? box.top) - box.top)}px`;
    el.style.height = `${Math.max(18, rect?.height ?? 22)}px`;
  });
  return (
    <div ref={ref} className="nb-drop-caret" aria-hidden="true">
      <span className="nb-drop-caret-tag">Link → {title}</span>
    </div>
  );
}

function FormatReport({
  format,
  onChange,
}: {
  format: ActiveFormatState;
  onChange: (format: ActiveFormatState) => void;
}) {
  const { bold, italic, href, blockType, headingLevel } = format;
  useEffect(
    () => onChange({ bold, italic, href, blockType, headingLevel }),
    [onChange, bold, italic, href, blockType, headingLevel],
  );
  return null;
}

export const NotebookEditorSurface = forwardRef<
  NotebookEditorHandle,
  {
    blocks: Block[];
    content: CardContent;
    blobUrls: Record<string, string>;
    editable: boolean;
    draggingPageId: string | null;
    /** Lines copied in this card, so a cut on one page can be pasted on another. */
    copies?: CopiedLines;
    onChange: (next: Block[], immediate: boolean, label: string) => void;
    newId: () => string;
    onPasteImage: (bytes: Uint8Array, mime: CanvasImageMime) => Promise<boolean>;
    onFormatChange: (format: ActiveFormatState) => void;
    onNavigatePage: (pageId: string) => void;
    onOpenLightbox: (img: LightboxImage) => void;
    onEndDragPage: () => void;
    onStep: (direction: "undo" | "redo") => void;
  }
>(function NotebookEditorSurface(
  {
    blocks,
    content,
    blobUrls,
    editable,
    draggingPageId,
    copies,
    onChange,
    newId,
    onPasteImage,
    onFormatChange,
    onNavigatePage,
    onOpenLightbox,
    onEndDragPage,
    onStep,
  },
  ref,
) {
  const resolvePageTitle = useCallback<ResolvePageTitle>(
    (pageId) => {
      const stored = content[pageId];
      if (stored?.type === "page") return { title: (stored as PageRecord).title, missing: false };
      return { title: "Missing page", missing: true };
    },
    [content],
  );

  const handle = usePrimitive(notebookEditor, {
    value: blocks,
    // The page is drawn before the next key press arrives, so that press edits the new page.
    onValueChange: (next, details) => {
      const step = CHANGE_STEPS[details.reason];
      flushSync(() => onChange(next, step.immediate, step.label));
    },
    editable,
    newId,
    copies,
    draggingPageId,
    pageTitle: (pageId) => resolvePageTitle(pageId).title,
    hasPage: (pageId) => content[pageId]?.type === "page",
    hasImage: (imageId) => content[imageId]?.type === "image",
    onPasteImage,
    onStep,
    onNavigatePage,
    onOpenLink: (href) => void window.scope?.canvasOpenLink?.(href).catch(() => {}),
    onEndDragPage,
  });
  const { api } = handle;

  useImperativeHandle(
    ref,
    () => ({
      toggleMark: (mark) => api.toggleMark(mark),
      setBlock: (kind) => api.setBlock(kind),
      openLinkPopover: () => api.openLink(),
      closePopovers: () => api.closePopups(),
      focusStart: () => api.focusStart(),
      insertImage: (imageId) => api.insertImage(imageId),
    }),
    [api],
  );

  const surface = useRef<HTMLDivElement>(null);
  const pictures = useMemo<Pictures>(
    () => ({ content, blobUrls, onOpenLightbox }),
    [content, blobUrls, onOpenLightbox],
  );
  const draggedPage = draggingPageId ? content[draggingPageId] : undefined;
  const draggedTitle = draggedPage?.type === "page" ? (draggedPage as PageRecord).title : "Page";

  return usePart(
    handle,
    "root",
    {},
    {
      ref: surface,
      className: "nb-editor-surface",
      children: ({ format, link, drop }) => (
        <EditorApiContext value={api}>
          <FormatReport format={format} onChange={onFormatChange} />
          <PageText resolvePageTitle={resolvePageTitle} pictures={pictures} />
          {drop && <DropCaret at={drop} title={draggedTitle} surface={surface} />}
          <NotebookBubbleMenu />
          <NotebookSlashMenu />
          <NotebookLinkPopover link={link} />
        </EditorApiContext>
      ),
    },
    "div",
  );
});
