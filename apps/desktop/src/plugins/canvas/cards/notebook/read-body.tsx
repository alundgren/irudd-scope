import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { FileText } from "lucide-react";
import type { CardContent } from "../../../../canvas-records/contract.ts";
import type { ImageRecord, PageRecord } from "./contract.ts";
import { isBlankPage, type Block, type Inline } from "./blocks.ts";
import type { LightboxImage } from "./lightbox.tsx";

function highlightText(text: string, query: string): ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const qLower = query.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  while (cursor < text.length) {
    const idx = lower.indexOf(qLower, cursor);
    if (idx === -1) {
      parts.push(text.slice(cursor));
      break;
    }
    if (idx > cursor) parts.push(text.slice(cursor, idx));
    parts.push(
      <mark key={key++} className="nb-mark">
        {text.slice(idx, idx + query.length)}
      </mark>,
    );
    cursor = idx + query.length;
  }
  return parts;
}

function renderInlines(
  inlines: readonly Inline[],
  content: CardContent,
  query: string,
  onNavigatePage: (pageId: string) => void,
): ReactNode {
  return inlines.map((node, index) => {
    if (node.type === "pageLink") {
      const target = content[node.pageId];
      const missing = target?.type !== "page";
      const label = missing ? "Missing page" : (target as PageRecord).title;
      return (
        <button
          key={index}
          type="button"
          className="nb-link-chip"
          data-missing={missing ? "true" : undefined}
          disabled={missing}
          onClick={(event) => {
            event.stopPropagation();
            if (!missing) onNavigatePage(node.pageId);
          }}
        >
          <FileText className="nb-link-chip-icon" aria-hidden="true" />
          <span>{highlightText(label, query)}</span>
        </button>
      );
    }

    let inner: ReactNode = highlightText(node.text, query);
    if (node.italic) inner = <em>{inner}</em>;
    if (node.bold) inner = <strong>{inner}</strong>;
    if (node.href) {
      const href = node.href;
      inner = (
        <a
          className="nb-ext-link"
          href={href}
          rel="noopener noreferrer"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void window.scope?.canvasOpenLink?.(href).catch(() => {});
          }}
        >
          {inner}
        </a>
      );
    }
    return <Fragment key={index}>{inner}</Fragment>;
  });
}

type Drawing = {
  content: CardContent;
  blobUrls: Record<string, string>;
  query: string;
  onNavigatePage: (pageId: string) => void;
  onOpenLightbox: (img: LightboxImage) => void;
};

const RICH_TAGS = {
  paragraph: "p",
  h1: "h1",
  h2: "h2",
  h3: "h3",
  quote: "blockquote",
  bullet: "li",
  ordered: "li",
} as const;

const RICH_CLASSES: Record<keyof typeof RICH_TAGS, string | undefined> = {
  paragraph: "nb-p",
  h1: "nb-h1",
  h2: "nb-h2",
  h3: "nb-h3",
  quote: "nb-quote",
  bullet: undefined,
  ordered: undefined,
};

function renderBlock(block: Block, drawing: Drawing): ReactNode {
  const { content, blobUrls, query, onNavigatePage, onOpenLightbox } = drawing;
  if (block.kind === "code") {
    return (
      <pre key={block.id} className="nb-code-block">
        <code>{highlightText(block.text, query)}</code>
      </pre>
    );
  }
  if (block.kind === "divider") return <hr key={block.id} className="nb-divider" />;
  if (block.kind === "image") {
    const rec = content[block.imageId];
    const img = rec?.type === "image" ? (rec as ImageRecord) : undefined;
    const src = img ? blobUrls[img.blobId] : undefined;
    return (
      <figure
        key={block.id}
        className="nb-read-figure"
        data-float={block.float}
        data-sized={block.width === undefined ? undefined : ""}
        style={block.width === undefined ? undefined : { width: `${block.width}%` }}
      >
        {src ? (
          <button
            type="button"
            className="nb-read-img-btn"
            aria-label={block.caption ? `Inspect ${block.caption}` : "Inspect image"}
            onClick={(event) => {
              event.stopPropagation();
              onOpenLightbox({ src, caption: block.caption });
            }}
          >
            <img
              className="nb-read-img"
              src={src}
              alt={block.caption || "Notebook image"}
              width={img?.w}
              height={img?.h}
            />
          </button>
        ) : (
          <div className="nb-read-img-placeholder" role="status">
            {img ? "Loading image…" : "Missing image"}
          </div>
        )}
        {block.caption && (
          <figcaption className="nb-read-caption">{highlightText(block.caption, query)}</figcaption>
        )}
      </figure>
    );
  }
  const Tag = RICH_TAGS[block.kind];
  const children = renderInlines(block.inlines, content, query, onNavigatePage);
  return (
    <Tag key={block.id} className={RICH_CLASSES[block.kind]}>
      {block.kind === "paragraph" && !block.inlines.length ? "\u00a0" : children}
    </Tag>
  );
}

/** Draws the blocks in order, with list items that follow each other inside one list. */
function renderBlocks(blocks: readonly Block[], drawing: Drawing): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < blocks.length;) {
    const block = blocks[i]!;
    if (block.kind !== "bullet" && block.kind !== "ordered") {
      out.push(renderBlock(block, drawing));
      i++;
      continue;
    }
    const items: ReactNode[] = [];
    for (; blocks[i]?.kind === block.kind; i++) items.push(renderBlock(blocks[i]!, drawing));
    out.push(
      block.kind === "bullet" ? (
        <ul key={`list-${block.id}`} className="nb-ul">
          {items}
        </ul>
      ) : (
        <ol key={`list-${block.id}`} className="nb-ol">
          {items}
        </ol>
      ),
    );
  }
  return out;
}

/**
 * Formatted read-in-place view rendered inside a zoomed tree node (>= 82% zoom).
 * Plain wheel scrolls inside this body while Ctrl/Command+wheel bubbles to the tree camera.
 */
export function NotebookReadBody({
  blocks,
  content,
  blobUrls,
  query,
  activeMatch,
  onNavigatePage,
  onOpenLightbox,
}: {
  blocks: readonly Block[];
  content: CardContent;
  blobUrls: Record<string, string>;
  query: string;
  activeMatch: boolean;
  onNavigatePage: (pageId: string) => void;
  onOpenLightbox: (img: LightboxImage) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      if (el.scrollHeight <= el.clientHeight) return;
      // Plain wheel scrolls inside the page rather than panning the tree when scrollable.
      event.stopPropagation();
    };
    el.addEventListener("wheel", onWheel, { passive: true });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    if (!activeMatch || !query) return;
    const firstMark = scrollRef.current?.querySelector("mark.nb-mark");
    if (firstMark && typeof firstMark.scrollIntoView === "function") {
      firstMark.scrollIntoView({ block: "center", behavior: "auto" });
    }
  }, [activeMatch, query]);

  return (
    <div ref={scrollRef} className="nb-node-read-body fm-paper fm-light">
      {isBlankPage(blocks) ? (
        <p className="nb-read-empty">Empty page</p>
      ) : (
        renderBlocks(blocks, { content, blobUrls, query, onNavigatePage, onOpenLightbox })
      )}
    </div>
  );
}
