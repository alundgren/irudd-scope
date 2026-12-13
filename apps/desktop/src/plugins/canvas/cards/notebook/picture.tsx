import { memo } from "react";
import type { CardContent } from "../../contract.ts";
import { extractImageIds, parseMarkdown } from "./doc.ts";
import { layoutNotebookTree } from "./layout.ts";

const PADDING = 48;

/**
 * Read-only miniature SVG tree shown inside a Notebook card on the main board.
 * Computes pure layout without loading image blobs so the board stays fast.
 */
export const NotebookPicture = memo(function NotebookPicture({
  content,
}: {
  content: CardContent;
}) {
  const layout = layoutNotebookTree(content);
  if (!layout.bounds || layout.nodes.length === 0) {
    return <span className="canvas-card-empty">Empty notebook</span>;
  }

  const { x, y, w, h } = layout.bounds;
  const viewBox = [x - PADDING, y - PADDING, w + PADDING * 2, h + PADDING * 2].join(" ");

  return (
    <svg
      className="notebook-picture"
      viewBox={viewBox}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label={`Notebook with ${layout.nodes.length} ${layout.nodes.length === 1 ? "page" : "pages"}`}
    >
      {layout.edges.map((edge) => (
        <path key={`${edge.from}-${edge.to}`} className="notebook-pic-edge" d={edge.d} />
      ))}
      {layout.nodes.map((node) => {
        const doc = parseMarkdown(node.page.body);
        const imageCount = Math.min(3, extractImageIds(doc).length);
        return (
          <g key={node.id} transform={`translate(${node.x} ${node.y})`}>
            <rect className="notebook-pic-card" width={node.w} height={node.h} rx={12} />
            <rect className="notebook-pic-head" width={node.w} height={58} rx={12} />
            <rect className="notebook-pic-head-sq" y={42} width={node.w} height={16} />
            <rect
              className="notebook-pic-title"
              x={22}
              y={20}
              width={node.w * 0.56}
              height={18}
              rx={4}
            />
            {imageCount > 0 ? (
              <>
                {Array.from({ length: imageCount }, (_, idx) => {
                  const gap = 12;
                  const innerW = node.w - 44;
                  const tileW = (innerW - gap * (imageCount - 1)) / imageCount;
                  return (
                    <rect
                      key={idx}
                      className="notebook-pic-img"
                      x={22 + idx * (tileW + gap)}
                      y={78}
                      width={tileW}
                      height={110}
                      rx={6}
                    />
                  );
                })}
                <rect
                  className="notebook-pic-line"
                  x={22}
                  y={210}
                  width={node.w - 44}
                  height={14}
                  rx={4}
                />
                <rect
                  className="notebook-pic-line"
                  x={22}
                  y={238}
                  width={node.w * 0.65}
                  height={14}
                  rx={4}
                />
              </>
            ) : (
              <>
                <rect
                  className="notebook-pic-line"
                  x={22}
                  y={84}
                  width={node.w - 44}
                  height={16}
                  rx={4}
                />
                <rect
                  className="notebook-pic-line"
                  x={22}
                  y={118}
                  width={node.w - 64}
                  height={16}
                  rx={4}
                />
                <rect
                  className="notebook-pic-line"
                  x={22}
                  y={152}
                  width={node.w - 44}
                  height={16}
                  rx={4}
                />
                <rect
                  className="notebook-pic-line"
                  x={22}
                  y={186}
                  width={node.w * 0.6}
                  height={16}
                  rx={4}
                />
                <rect
                  className="notebook-pic-line"
                  x={22}
                  y={224}
                  width={node.w - 80}
                  height={16}
                  rx={4}
                />
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
});
