import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp, Maximize2, Plus, Search, X } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import { HintButton } from "../../hint-button.tsx";
import {
  CanvasSurface,
  CanvasSurfaceGrid,
  CanvasSurfaceShield,
  CanvasSurfaceWorld,
  boundsOf,
  boundsToRect,
  cameraToViewport,
  useCanvasSurfaceController,
  viewportToCamera,
} from "../../../../renderer/primitives/canvas-surface-react.tsx";
import { CanvasViewControls } from "../../board-bar.tsx";
import type { CanvasCamera, CardContent } from "../../../../canvas-records/contract.ts";
import { ancestorsOf, childrenOf, pagesOf } from "./contract.ts";
import { crossLinkArcs, layoutNotebookTree, type TreeNodeLayout } from "./layout.ts";
import type { LightboxImage } from "./lightbox.tsx";
import { searchNotebook } from "./search.ts";
import {
  BIRD_MAX_ZOOM,
  NotebookTreeNode,
  READ_MIN_ZOOM,
  nextZoomTier,
  type ZoomTier,
} from "./tree-node.tsx";

const TREE_MIN_ZOOM = 0.1;
const TREE_MAX_ZOOM = 2.0;
const SKIM_TARGET_ZOOM = 0.58;
const READ_TARGET_ZOOM = 0.96;

/** Zoomable left-to-right spatial tree view for a Notebook card. */
export function NotebookTreeView({
  content,
  blobUrls,
  highlighted,
  editable,
  active,
  camera,
  onCamera,
  collapsed,
  onToggleCollapse,
  onExpandAncestors,
  onOpenPage,
  onCreateFirstPage,
  onOpenLightbox,
  tools,
  viewTools,
  onOpenToolbar,
  searchQuery,
  onSearchQueryChange,
  onRegisterSearchFocus,
}: {
  content: CardContent;
  blobUrls: Record<string, string>;
  highlighted?: readonly string[];
  editable: boolean;
  active: boolean;
  camera: CanvasCamera;
  onCamera: (camera: CanvasCamera) => void;
  collapsed: ReadonlySet<string>;
  onToggleCollapse: (pageId: string) => void;
  onExpandAncestors: (pageIds: readonly string[]) => void;
  onOpenPage: (pageId: string) => void;
  onCreateFirstPage: () => void;
  onOpenLightbox: (img: LightboxImage) => void;
  tools: HTMLElement | null;
  viewTools?: HTMLElement | null;
  onOpenToolbar?: () => void;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  onRegisterSearchFocus: (focus: () => void) => () => void;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const controller = useCanvasSurfaceController();
  const viewport = useMemo(() => cameraToViewport(camera), [camera.x, camera.y, camera.zoom]);
  const liveViewportRef = useRef(viewport);
  liveViewportRef.current = viewport;

  const [tier, setTier] = useState<ZoomTier>(() =>
    camera.zoom < BIRD_MAX_ZOOM ? "bird" : camera.zoom >= READ_MIN_ZOOM ? "read" : "skim",
  );
  useEffect(() => {
    setTier((prev) => nextZoomTier(camera.zoom, prev));
  }, [camera.zoom]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [matchCursor, setMatchCursor] = useState(0);

  const layout = useMemo(() => layoutNotebookTree(content, collapsed), [content, collapsed]);
  const search = useMemo(
    () => searchNotebook(content, searchQuery, collapsed),
    [content, searchQuery, collapsed],
  );
  const highlightedSet = useMemo(() => new Set(highlighted ?? []), [highlighted]);

  const pageEntries = useMemo(() => pagesOf(content), [content]);
  const hasPages = pageEntries.length > 0;

  // Keep matchCursor in range when search results change.
  useEffect(() => {
    setMatchCursor(0);
  }, [search.query]);

  const activeMatchPageId =
    search.matches.length > 0
      ? search.matches[
          ((matchCursor % search.matches.length) + search.matches.length) % search.matches.length
        ]!.pageId
      : null;

  const focusNode = useCallback(
    (node: TreeNodeLayout, targetZoom?: number) => {
      const el = surfaceRef.current;
      const width = el?.clientWidth || 1000;
      const height = el?.clientHeight || 700;
      const zoom = Math.min(
        TREE_MAX_ZOOM,
        Math.max(TREE_MIN_ZOOM, targetZoom ?? liveViewportRef.current.zoom),
      );
      const cx = node.x + node.w / 2;
      const cy = node.y + node.h / 2;
      const next = {
        x: Math.round(width / 2 - cx * zoom),
        y: Math.round(height / 2 - cy * zoom),
        zoom,
      };
      controller.setViewport(next, { reason: "imperative" });
      onCamera(viewportToCamera(next));
    },
    [controller, onCamera],
  );

  const fitBounds = useCallback(
    (rect: { x: number; y: number; w: number; h: number } | null) => {
      if (!rect) return;
      controller.fitTo(boundsToRect(rect), { padding: 56 });
    },
    [controller],
  );

  const fitAll = useCallback(() => {
    fitBounds(layout.bounds);
  }, [fitBounds, layout.bounds]);

  const fitMatches = useCallback(() => {
    if (!search.matches.length) return;
    const matchBoxes = search.matches
      .map((m) => layout.byId[m.pageId])
      .filter((n): n is TreeNodeLayout => Boolean(n))
      .map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
    if (!matchBoxes.length) return;
    fitBounds(boundsOf(matchBoxes) ?? null);
  }, [fitBounds, layout.byId, search.matches]);

  // Fit the whole tree automatically once on initial load if camera is still at default identity.
  const autoFittedRef = useRef(false);
  useEffect(() => {
    if (autoFittedRef.current || !layout.bounds) return;
    autoFittedRef.current = true;
    const isDefault = camera.x === -80 && camera.y === -80 && camera.zoom === 1;
    if (isDefault) {
      requestAnimationFrame(() => fitAll());
    }
  }, [camera.x, camera.y, camera.zoom, fitAll, layout.bounds]);

  const pendingFocusRef = useRef<{ pageId: string; zoom: number } | null>(null);
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    const node = layout.byId[pending.pageId];
    if (!node) return;
    pendingFocusRef.current = null;
    focusNode(node, pending.zoom);
  }, [layout.byId, focusNode]);

  const flyToPage = useCallback(
    (pageId: string, minZoom = READ_TARGET_ZOOM) => {
      setSelectedId(pageId);
      const ancestors = ancestorsOf(content, pageId);
      const hiddenAncestors = ancestors.filter((id) => collapsed.has(id));
      const targetZoom = Math.max(liveViewportRef.current.zoom, minZoom);
      if (hiddenAncestors.length) {
        pendingFocusRef.current = { pageId, zoom: targetZoom };
        onExpandAncestors(hiddenAncestors);
        return;
      }
      const node = layout.byId[pageId];
      if (node) focusNode(node, targetZoom);
    },
    [collapsed, content, focusNode, layout.byId, onExpandAncestors],
  );

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (!search.matches.length) return;
      const nextIdx = (matchCursor + delta + search.matches.length) % search.matches.length;
      setMatchCursor(nextIdx);
      const pageId = search.matches[nextIdx]!.pageId;
      flyToPage(pageId, READ_TARGET_ZOOM);
    },
    [flyToPage, matchCursor, search.matches],
  );

  // Register focusSearch so Cmd/Ctrl+F opens a stowed dock and focuses the input.
  useEffect(() => {
    return onRegisterSearchFocus(() => {
      onOpenToolbar?.();
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    });
  }, [onOpenToolbar, onRegisterSearchFocus]);

  // Keyboard navigation on the tree surface.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        onOpenToolbar?.();
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }

      if (inInput) return;
      if (!layout.nodes.length) return;

      const currentId = selectedId && layout.byId[selectedId] ? selectedId : layout.nodes[0]!.id;
      const current = layout.byId[currentId];
      if (!current) return;

      if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (target?.closest("button, a, [role='button']")) return;
        event.preventDefault();
        onOpenPage(currentId);
        return;
      }

      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (current.collapsed) {
          onToggleCollapse(currentId);
        } else if (current.childIds.length > 0) {
          flyToPage(current.childIds[0]!, liveViewportRef.current.zoom);
        }
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (current.page.parentId && layout.byId[current.page.parentId]) {
          flyToPage(current.page.parentId, liveViewportRef.current.zoom);
        }
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const siblings = childrenOf(content, current.page.parentId);
        const idx = siblings.findIndex(([id]) => id === currentId);
        if (idx === -1) return;
        const nextIdx = event.key === "ArrowDown" ? idx + 1 : idx - 1;
        const next = siblings[nextIdx];
        if (next && layout.byId[next[0]]) {
          flyToPage(next[0], liveViewportRef.current.zoom);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    content,
    flyToPage,
    layout.byId,
    layout.nodes,
    onOpenPage,
    onOpenToolbar,
    onToggleCollapse,
    selectedId,
  ]);

  const arcs = useMemo(
    () => crossLinkArcs(layout, content, hoveredId ?? selectedId),
    [layout, content, hoveredId, selectedId],
  );

  // Compute SVG bounding box so edges/arcs never clip.
  const svgExtent = useMemo(() => {
    if (!layout.bounds) return { x: 0, y: 0, w: 1, h: 1 };
    const pad = 260;
    return {
      x: layout.bounds.x - pad,
      y: layout.bounds.y - pad,
      w: layout.bounds.w + pad * 2,
      h: layout.bounds.h + pad * 2,
    };
  }, [layout.bounds]);

  return (
    <div className="nb-tree-host">
      <CanvasSurface
        ref={surfaceRef}
        className="canvas-surface nb-tree-surface"
        controller={controller}
        viewport={viewport}
        minZoom={TREE_MIN_ZOOM}
        maxZoom={TREE_MAX_ZOOM}
        active={active}
        rest={() => (layout.bounds ? boundsToRect(layout.bounds) : "identity")}
        onViewportChange={(next) => {
          liveViewportRef.current = next;
          setTier((prev) => nextZoomTier(next.zoom, prev));
          onCamera(viewportToCamera(next));
        }}
        onSurfacePress={() => setSelectedId(null)}
      >
        <CanvasSurfaceGrid className="canvas-grid" />
        <CanvasSurfaceWorld className="canvas-layer">
          {hasPages && (
            <>
              <svg
                className="nb-tree-svg"
                style={{
                  left: svgExtent.x,
                  top: svgExtent.y,
                  width: svgExtent.w,
                  height: svgExtent.h,
                }}
                viewBox={`${svgExtent.x} ${svgExtent.y} ${svgExtent.w} ${svgExtent.h}`}
                aria-hidden="true"
              >
                {layout.edges.map((edge) => {
                  const key = `${edge.from}->${edge.to}`;
                  const lit = search.litEdges.has(key);
                  const dimmed = search.query.length > 0 && !lit;
                  return (
                    <path
                      key={key}
                      className="nb-tree-edge"
                      data-lit={lit ? "true" : undefined}
                      data-dimmed={dimmed ? "true" : undefined}
                      d={edge.d}
                    />
                  );
                })}
                {arcs.map((arc) => (
                  <path key={`arc-${arc.from}-${arc.to}`} className="nb-tree-arc" d={arc.d} />
                ))}
              </svg>

              {layout.nodes.map((node) => (
                <NotebookTreeNode
                  key={node.id}
                  node={node}
                  tier={tier}
                  content={content}
                  blobUrls={blobUrls}
                  selected={selectedId === node.id}
                  highlighted={highlightedSet.has(node.id)}
                  searching={search.query.length > 0}
                  searchQuery={search.query}
                  match={search.byPageId[node.id]}
                  activeMatch={activeMatchPageId === node.id}
                  hiddenMatchCount={search.hiddenMatchCounts[node.id] ?? 0}
                  onSelect={(id, zoomToSkim) => {
                    setSelectedId(id);
                    if (zoomToSkim) {
                      const target = layout.byId[id];
                      if (target) focusNode(target, SKIM_TARGET_ZOOM);
                    }
                  }}
                  onHover={setHoveredId}
                  onOpen={onOpenPage}
                  onToggleCollapse={onToggleCollapse}
                  onNavigatePage={(pageId) => flyToPage(pageId, READ_TARGET_ZOOM)}
                  onOpenLightbox={onOpenLightbox}
                />
              ))}
            </>
          )}
        </CanvasSurfaceWorld>
        <CanvasSurfaceShield className="canvas-shield" />
      </CanvasSurface>

      {!hasPages && (
        <div className="nb-empty-tree" role="region" aria-label="Empty notebook">
          <div className="nb-empty-card">
            <h3 className="nb-empty-title">No pages yet</h3>
            <p className="nb-empty-copy">
              Start with a root page, then add subpages and paste images to grow a zoomable tree.
            </p>
            {editable && (
              <Button variant="primary" size="sm" onClick={onCreateFirstPage}>
                <Plus aria-hidden="true" /> Create first page
              </Button>
            )}
          </div>
        </div>
      )}

      {tools &&
        createPortal(
          <>
            <span className="canvas-dock-sep" aria-hidden="true" />
            <div className="nb-dock-search" role="search" aria-label="Search notebook">
              <Search className="nb-dock-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="nb-dock-search-input"
                placeholder="Search pages…"
                aria-label="Search notebook pages"
                value={searchQuery}
                onChange={(event) => onSearchQueryChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    stepMatch(event.shiftKey ? -1 : 1);
                  } else if (event.key === "Escape" && searchQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    onSearchQueryChange("");
                  }
                }}
              />
              {search.query && (
                <>
                  <span className="nb-dock-search-count" aria-live="polite">
                    {search.matches.length > 0
                      ? `${(((matchCursor % search.matches.length) + search.matches.length) % search.matches.length) + 1}/${search.matches.length}`
                      : "No matches"}
                  </span>
                  <HintButton
                    size="icon-xs"
                    variant="ghost"
                    hint="Previous match"
                    shortcut="shift+enter"
                    disabled={search.matches.length === 0}
                    onClick={() => stepMatch(-1)}
                  >
                    <ChevronUp />
                  </HintButton>
                  <HintButton
                    size="icon-xs"
                    variant="ghost"
                    hint="Next match"
                    shortcut="enter"
                    disabled={search.matches.length === 0}
                    onClick={() => stepMatch(1)}
                  >
                    <ChevronDown />
                  </HintButton>
                  <HintButton
                    size="icon-xs"
                    variant="ghost"
                    hint="Fit matches"
                    disabled={search.matches.length === 0}
                    onClick={fitMatches}
                  >
                    <Maximize2 />
                  </HintButton>
                  <HintButton
                    size="icon-xs"
                    variant="ghost"
                    hint="Clear search"
                    shortcut="escape"
                    onClick={() => onSearchQueryChange("")}
                  >
                    <X />
                  </HintButton>
                </>
              )}
            </div>
          </>,
          tools,
        )}

      {viewTools &&
        createPortal(
          <CanvasViewControls
            zoom={viewport.zoom}
            minZoom={TREE_MIN_ZOOM}
            maxZoom={TREE_MAX_ZOOM}
            fitTitle="Fit tree · Ctrl+0"
            onZoom={(dir) => controller.zoomStep(dir)}
            onResetZoom={() => fitAll()}
            onFit={() => fitAll()}
          />,
          viewTools,
        )}
    </div>
  );
}
