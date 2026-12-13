import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { FileText } from "lucide-react";
import type { CardContent } from "../../contract.ts";
import type { ImageRecord, PageRecord } from "./contract.ts";
import type { Block, Doc, Inline } from "./doc.ts";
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
    if (node.code) inner = <code className="nb-inline-code">{inner}</code>;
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

function renderBlock(
  block: Block,
  index: number,
  content: CardContent,
  blobUrls: Record<string, string>,
  query: string,
  onNavigatePage: (pageId: string) => void,
  onOpenLightbox: (img: LightboxImage) => void,
): ReactNode {
  switch (block.type) {
    case "paragraph":
      return (
        <p key={index} className="nb-p">
          {block.inlines.length
            ? renderInlines(block.inlines, content, query, onNavigatePage)
            : "\u00a0"}
        </p>
      );
    case "heading": {
      const children = renderInlines(block.inlines, content, query, onNavigatePage);
      if (block.level === 1)
        return (
          <h1 key={index} className="nb-h1">
            {children}
          </h1>
        );
      if (block.level === 2)
        return (
          <h2 key={index} className="nb-h2">
            {children}
          </h2>
        );
      return (
        <h3 key={index} className="nb-h3">
          {children}
        </h3>
      );
    }
    case "bulletList":
      return (
        <ul key={index} className="nb-ul">
          {block.items.map((item, i) => (
            <li key={i}>{renderInlines(item, content, query, onNavigatePage)}</li>
          ))}
        </ul>
      );
    case "orderedList":
      return (
        <ol key={index} className="nb-ol">
          {block.items.map((item, i) => (
            <li key={i}>{renderInlines(item, content, query, onNavigatePage)}</li>
          ))}
        </ol>
      );
    case "blockquote":
      return (
        <blockquote key={index} className="nb-quote">
          {renderInlines(block.inlines, content, query, onNavigatePage)}
        </blockquote>
      );
    case "codeBlock":
      return (
        <pre key={index} className="nb-code-block">
          <code>{highlightText(block.text, query)}</code>
        </pre>
      );
    case "divider":
      return <hr key={index} className="nb-divider" />;
    case "imageBlock": {
      const rec = content[block.imageId];
      const img = rec?.type === "image" ? (rec as ImageRecord) : undefined;
      const src = img ? blobUrls[img.blobId] : undefined;
      return (
        <figure key={index} className="nb-read-figure">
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
            <figcaption className="nb-read-caption">
              {highlightText(block.caption, query)}
            </figcaption>
          )}
        </figure>
      );
    }
  }
}

/**
 * Formatted read-in-place view rendered inside a zoomed tree node (>= 82% zoom).
 * Plain wheel scrolls inside this body while Ctrl/Command+wheel bubbles to the tree camera.
 */
export function NotebookReadBody({
  doc,
  content,
  blobUrls,
  query,
  activeMatch,
  onNavigatePage,
  onOpenLightbox,
}: {
  doc: Doc;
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

  const isEmpty =
    doc.blocks.length === 1 &&
    doc.blocks[0]?.type === "paragraph" &&
    doc.blocks[0].inlines.length === 0;

  return (
    <div ref={scrollRef} className="nb-node-read-body fm-paper fm-light">
      {isEmpty ? (
        <p className="nb-read-empty">Empty page</p>
      ) : (
        doc.blocks.map((block, index) =>
          renderBlock(block, index, content, blobUrls, query, onNavigatePage, onOpenLightbox),
        )
      )}
    </div>
  );
}
