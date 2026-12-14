import { memo, useMemo } from "react";
import { Image as ImageIcon, Minus, Plus } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../../renderer/components/ui/tooltip.tsx";
import type { CardContent } from "../../../../canvas-records/contract.ts";
import type { ImageRecord, PageRecord } from "./contract.ts";
import { extractHeadings, extractImageIds, extractPlainText, pageBlocks } from "./blocks.ts";
import type { TreeNodeLayout } from "./layout.ts";
import type { LightboxImage } from "./lightbox.tsx";
import { NotebookReadBody } from "./read-body.tsx";
import type { PageSearchMatch } from "./search.ts";

export type ZoomTier = "bird" | "skim" | "read";

export const BIRD_MAX_ZOOM = 0.38;
export const READ_MIN_ZOOM = 0.82;
const HYSTERESIS = 0.02;

export function nextZoomTier(zoom: number, previous: ZoomTier): ZoomTier {
  if (previous === "bird") {
    if (zoom >= READ_MIN_ZOOM) return "read";
    if (zoom >= BIRD_MAX_ZOOM + HYSTERESIS) return "skim";
    return "bird";
  }
  if (previous === "read") {
    if (zoom < BIRD_MAX_ZOOM) return "bird";
    if (zoom < READ_MIN_ZOOM - HYSTERESIS) return "skim";
    return "read";
  }
  // previous === "skim"
  if (zoom < BIRD_MAX_ZOOM - HYSTERESIS) return "bird";
  if (zoom >= READ_MIN_ZOOM + HYSTERESIS) return "read";
  return "skim";
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export const NotebookTreeNode = memo(function NotebookTreeNode({
  node,
  tier,
  content,
  blobUrls,
  selected,
  highlighted,
  searching,
  searchQuery,
  match,
  activeMatch,
  hiddenMatchCount,
  onSelect,
  onHover,
  onOpen,
  onToggleCollapse,
  onNavigatePage,
  onOpenLightbox,
}: {
  node: TreeNodeLayout;
  tier: ZoomTier;
  content: CardContent;
  blobUrls: Record<string, string>;
  selected: boolean;
  highlighted: boolean;
  searching: boolean;
  searchQuery: string;
  match: PageSearchMatch | undefined;
  activeMatch: boolean;
  hiddenMatchCount: number;
  onSelect: (id: string, zoomToSkim: boolean) => void;
  onHover: (id: string | null) => void;
  onOpen: (id: string) => void;
  onToggleCollapse: (id: string) => void;
  onNavigatePage: (pageId: string) => void;
  onOpenLightbox: (img: LightboxImage) => void;
}) {
  const blocks = pageBlocks(content, node.id);
  const resolveTitle = (id: string) => {
    const rec = content[id];
    return rec?.type === "page" ? (rec as PageRecord).title : "Missing page";
  };
  const headings = useMemo(() => extractHeadings(blocks, resolveTitle), [blocks, content]);
  const imageIds = useMemo(() => extractImageIds(blocks), [blocks]);
  const excerpt = useMemo(() => {
    const plain = extractPlainText(blocks, resolveTitle).replace(/\s+/g, " ").trim();
    return plain.length > 220 ? `${plain.slice(0, 220)}…` : plain;
  }, [blocks, content]);

  const resolvedThumbs = useMemo(() => {
    const list: { id: string; src: string | undefined; w: number; h: number }[] = [];
    for (const id of imageIds) {
      const rec = content[id];
      if (rec?.type !== "image") continue;
      const img = rec as ImageRecord;
      list.push({ id, src: blobUrls[img.blobId], w: img.w, h: img.h });
    }
    return list;
  }, [imageIds, content, blobUrls]);

  const dimmed = searching && !match && hiddenMatchCount === 0;
  const hasChildren = node.childIds.length > 0;

  return (
    <article
      className="nb-tree-node"
      data-page-id={node.id}
      data-tier={tier}
      data-selected={selected ? "true" : undefined}
      data-highlighted={highlighted ? "true" : undefined}
      data-match={match ? "true" : undefined}
      data-active-match={activeMatch ? "true" : undefined}
      data-dimmed={dimmed ? "true" : undefined}
      style={{
        transform: `translate(${node.x}px, ${node.y}px)`,
        width: node.w,
        height: node.h,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        onSelect(node.id, tier === "bird");
      }}
      onDoubleClick={(event) => {
        event.stopPropagation();
        onOpen(node.id);
      }}
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onHover(null)}
    >
      {tier === "bird" ? (
        <div className="nb-bird-body">
          <div className="nb-bird-head">
            <h3 className="nb-bird-title">{node.page.title}</h3>
            {match && (
              <span className="nb-match-pill" aria-label={plural(match.count, "match", "matches")}>
                {match.count}
              </span>
            )}
          </div>
          {resolvedThumbs.length > 0 ? (
            <div className="nb-bird-thumbs" data-count={Math.min(3, resolvedThumbs.length)}>
              {resolvedThumbs.slice(0, 3).map((thumb) => (
                <div key={thumb.id} className="nb-thumb-tile">
                  {thumb.src ? (
                    <img src={thumb.src} alt="" className="nb-thumb-img" />
                  ) : (
                    <ImageIcon className="nb-thumb-fallback" aria-hidden="true" />
                  )}
                </div>
              ))}
            </div>
          ) : headings.length > 0 ? (
            <ul className="nb-bird-outline">
              {headings.slice(0, 3).map((heading, idx) => (
                <li key={idx}>{heading.text}</li>
              ))}
            </ul>
          ) : (
            <p className="nb-bird-snippet">{excerpt || "Empty page"}</p>
          )}
          {(node.totalDescendants > 0 || resolvedThumbs.length > 0) && (
            <div className="nb-bird-meta">
              <span>
                {node.totalDescendants > 0
                  ? plural(node.totalDescendants, "subpage", "subpages")
                  : ""}
              </span>
              {resolvedThumbs.length > 0 && (
                <span className="nb-bird-img-count">
                  <ImageIcon className="nb-meta-icon" aria-hidden="true" />
                  {resolvedThumbs.length}
                </span>
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          <header className="nb-node-head">
            <h3 className="nb-node-title" title={node.page.title}>
              {node.page.title}
            </h3>
            {match && (
              <span className="nb-match-pill" aria-label={plural(match.count, "match", "matches")}>
                {match.count}
              </span>
            )}
            <Button
              size="xs"
              variant="ghost"
              className="nb-node-open"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onOpen(node.id);
              }}
            >
              Open
            </Button>
          </header>

          {tier === "skim" ? (
            <div className="nb-skim-body fm-paper fm-light">
              {headings.length > 0 && (
                <div className="nb-skim-headings">
                  {headings.slice(0, 3).map((heading, idx) => (
                    <span key={idx} className="nb-heading-chip">
                      {heading.text}
                    </span>
                  ))}
                </div>
              )}
              {resolvedThumbs.length > 0 && (
                <div className="nb-skim-thumbs">
                  {resolvedThumbs.slice(0, 2).map((thumb) => (
                    <div key={thumb.id} className="nb-skim-thumb">
                      {thumb.src ? (
                        <img src={thumb.src} alt="" className="nb-thumb-img" />
                      ) : (
                        <ImageIcon className="nb-thumb-fallback" aria-hidden="true" />
                      )}
                    </div>
                  ))}
                  {resolvedThumbs.length > 2 && (
                    <span className="nb-skim-more">+{resolvedThumbs.length - 2}</span>
                  )}
                </div>
              )}
              {match?.snippet ? (
                <p className="nb-skim-excerpt">
                  {match.snippet.before}
                  <mark className="nb-mark">{match.snippet.match}</mark>
                  {match.snippet.after}
                </p>
              ) : (
                <p className="nb-skim-excerpt">{excerpt || "Empty page"}</p>
              )}
            </div>
          ) : (
            <NotebookReadBody
              blocks={blocks}
              content={content}
              blobUrls={blobUrls}
              query={searching ? searchQuery : ""}
              activeMatch={activeMatch}
              onNavigatePage={onNavigatePage}
              onOpenLightbox={onOpenLightbox}
            />
          )}
        </>
      )}

      {hasChildren && (
        <Tooltip type="description">
          <TooltipTrigger
            className="nb-collapse-btn"
            data-collapsed={node.collapsed ? "true" : undefined}
            data-hidden-matches={hiddenMatchCount > 0 ? "true" : undefined}
            aria-expanded={!node.collapsed}
            aria-label={
              node.collapsed
                ? `Expand ${plural(node.totalDescendants, "subpage", "subpages")}${hiddenMatchCount > 0 ? `, ${plural(hiddenMatchCount, "match", "matches")} inside` : ""}`
                : `Collapse subpages of ${node.page.title}`
            }
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onToggleCollapse(node.id);
            }}
          >
            {node.collapsed ? (
              <>
                <Plus className="nb-collapse-icon" aria-hidden="true" />
                <span>{node.totalDescendants}</span>
                {hiddenMatchCount > 0 && (
                  <span className="nb-hidden-hits">· {hiddenMatchCount}</span>
                )}
              </>
            ) : (
              <Minus className="nb-collapse-icon" aria-hidden="true" />
            )}
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {node.collapsed
              ? hiddenMatchCount > 0
                ? `${plural(node.totalDescendants, "subpage", "subpages")} · ${plural(hiddenMatchCount, "match", "matches")} inside`
                : `Show ${plural(node.totalDescendants, "subpage", "subpages")}`
              : "Collapse branch"}
          </TooltipContent>
        </Tooltip>
      )}
    </article>
  );
});
