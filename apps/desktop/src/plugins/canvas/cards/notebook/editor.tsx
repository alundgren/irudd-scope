import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NotebookViewState } from "../../contract.ts";
import { keyBetween } from "../../../../canvas-records/order.ts";
import type { CardEditorProps } from "../views.ts";
import { useNotebookBlobs } from "./blob-cache.ts";
import type { PageRecord } from "./contract.ts";
import { NotebookLightbox, type LightboxImage } from "./lightbox.tsx";
import { NotebookPageView } from "./page-view.tsx";
import { NotebookTreeView } from "./tree-view.tsx";
import "./style.css";

/**
 * Full-tab Notebook card editor: switches between the zoomable spatial Tree view
 * (sharing the bottom-right CanvasDock) and the always-editable Open Page view
 * (with a full-width 40 px header and shifted Card Chat latch).
 */
export function NotebookEditor({
  tabId,
  cardId,
  content,
  history,
  highlighted,
  editable,
  active,
  camera,
  onCamera,
  onBack,
  write,
  step,
  newId,
  onFlush,
  onEscape,
  tools,
  viewTools,
  onOpenToolbar,
  onDockVisible,
  notebookState,
  onNotebookState,
}: CardEditorProps) {
  const [localState, setLocalState] = useState<NotebookViewState>(() => notebookState ?? {});
  const state = notebookState ?? localState;

  const updateState = useCallback(
    (patch: (prev: NotebookViewState) => NotebookViewState) => {
      const next = patch(state);
      setLocalState(next);
      onNotebookState?.(next);
    },
    [onNotebookState, state],
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null);
  const closePopoversRef = useRef<(() => boolean) | null>(null);
  const focusSearchRef = useRef<(() => void) | null>(null);

  const blobs = useNotebookBlobs(tabId ?? "", cardId, content);

  const openPageId =
    state.openPage && content[state.openPage]?.type === "page" ? state.openPage : undefined;
  const openPage = openPageId ? (content[openPageId] as PageRecord) : undefined;
  const sidebarHidden = Boolean(state.sidebarHidden);
  const collapsed = useMemo(() => new Set(state.collapsed ?? []), [state.collapsed]);

  // Hide the bottom-right CanvasDock and offset the top-right ChatLatch while a page is open.
  useEffect(() => {
    onDockVisible?.(!openPageId);
    return () => onDockVisible?.(true);
  }, [onDockVisible, openPageId]);

  const setOpenPage = useCallback(
    (pageId: string | undefined) => {
      updateState((prev) => {
        const { openPage: _prev, ...rest } = prev;
        return pageId ? { ...rest, openPage: pageId } : rest;
      });
    },
    [updateState],
  );

  const toggleCollapse = useCallback(
    (pageId: string) => {
      updateState((prev) => {
        const next = new Set(prev.collapsed ?? []);
        if (next.has(pageId)) next.delete(pageId);
        else next.add(pageId);
        const list = [...next];
        const { collapsed: _prev, ...rest } = prev;
        return list.length ? { ...rest, collapsed: list } : rest;
      });
    },
    [updateState],
  );

  const expandAncestors = useCallback(
    (pageIds: readonly string[]) => {
      updateState((prev) => {
        const next = new Set(prev.collapsed ?? []);
        for (const id of pageIds) next.delete(id);
        const list = [...next];
        const { collapsed: _prev, ...rest } = prev;
        return list.length ? { ...rest, collapsed: list } : rest;
      });
    },
    [updateState],
  );

  const toggleSidebar = useCallback(() => {
    updateState((prev) => ({ ...prev, sidebarHidden: !prev.sidebarHidden }));
  }, [updateState]);

  const createFirstPage = useCallback(() => {
    if (!editable) return;
    const id = newId();
    const record: PageRecord = {
      type: "page",
      order: keyBetween(undefined, undefined),
      title: "Untitled page",
    };
    write("Create page", [{ op: "put", id, value: record }]);
    setOpenPage(id);
  }, [editable, newId, setOpenPage, write]);

  // Layered Escape cascade: Lightbox/popovers -> Open Page to Tree -> Clear Tree search -> Tree to Board.
  const handleEscape = useCallback((): boolean => {
    if (lightbox) {
      setLightbox(null);
      return true;
    }
    if (closePopoversRef.current?.()) {
      return true;
    }
    if (openPageId) {
      setOpenPage(undefined);
      return true;
    }
    if (searchQuery) {
      setSearchQuery("");
      return true;
    }
    onBack?.();
    return Boolean(onBack);
  }, [lightbox, onBack, openPageId, searchQuery, setOpenPage]);

  useEffect(() => {
    if (onEscape) return onEscape(handleEscape);
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (handleEscape()) event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, handleEscape, onEscape]);

  const registerClosePopovers = useCallback((fn: () => boolean) => {
    closePopoversRef.current = fn;
    return () => {
      if (closePopoversRef.current === fn) closePopoversRef.current = null;
    };
  }, []);

  const registerSearchFocus = useCallback((fn: () => void) => {
    focusSearchRef.current = fn;
    return () => {
      if (focusSearchRef.current === fn) focusSearchRef.current = null;
    };
  }, []);

  return (
    <div className="nb-root">
      {openPageId && openPage ? (
        <NotebookPageView
          tabId={tabId ?? ""}
          cardId={cardId}
          pageId={openPageId}
          page={openPage}
          content={content}
          history={history}
          blobs={blobs}
          editable={editable}
          active={active}
          sidebarHidden={sidebarHidden}
          onToggleSidebar={toggleSidebar}
          onBackToTree={() => setOpenPage(undefined)}
          onSelectPage={(id) => setOpenPage(id)}
          onOpenLightbox={setLightbox}
          write={write}
          step={step}
          newId={newId}
          onFlush={onFlush}
          onRegisterClosePopovers={registerClosePopovers}
        />
      ) : (
        <NotebookTreeView
          content={content}
          blobUrls={blobs.urls}
          highlighted={highlighted}
          editable={editable}
          active={active}
          camera={camera}
          onCamera={onCamera}
          collapsed={collapsed}
          onToggleCollapse={toggleCollapse}
          onExpandAncestors={expandAncestors}
          onOpenPage={(id) => setOpenPage(id)}
          onCreateFirstPage={createFirstPage}
          onOpenLightbox={setLightbox}
          tools={tools}
          viewTools={viewTools}
          onOpenToolbar={onOpenToolbar}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          onRegisterSearchFocus={registerSearchFocus}
        />
      )}

      <NotebookLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </div>
  );
}
