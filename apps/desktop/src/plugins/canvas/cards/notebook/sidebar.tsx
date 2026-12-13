import { useMemo, useState, type DragEvent } from "react";
import { Image as ImageIcon, Plus } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import type { CardContent } from "../../contract.ts";
import { descendantsOf } from "./contract.ts";
import { extractImageIds, parseMarkdown } from "./doc.ts";
import { flattenedTree } from "./layout.ts";
import { NOTEBOOK_PAGE_DRAG_MIME } from "./editor/surface.tsx";

export type SidebarDropPosition = "before" | "inside" | "after";

/**
 * Putty enamel Pages cabinet beside an open Notebook page.
 * Dragging a page within the list reorders or reparents it; dragging a page onto
 * the document sheet inserts a live clickable page-link chip at the drop caret.
 */
export function NotebookSidebar({
  content,
  openPageId,
  editable,
  draggingPageId,
  onSelectPage,
  onAddSubpage,
  onMovePage,
  onStartDragPage,
  onEndDragPage,
}: {
  content: CardContent;
  openPageId: string;
  editable: boolean;
  draggingPageId: string | null;
  onSelectPage: (pageId: string) => void;
  onAddSubpage: (parentId: string) => void;
  onMovePage: (pageId: string, targetId: string, position: SidebarDropPosition) => void;
  onStartDragPage: (pageId: string) => void;
  onEndDragPage: () => void;
}) {
  const rows = useMemo(() => flattenedTree(content), [content]);
  const [dropHint, setDropHint] = useState<{
    targetId: string;
    position: SidebarDropPosition;
  } | null>(null);

  const imageCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const row of rows) {
      map[row.id] = extractImageIds(parseMarkdown(row.page.body)).length;
    }
    return map;
  }, [rows]);

  const canDropOn = (sourceId: string, targetId: string): boolean => {
    if (!sourceId || sourceId === targetId) return false;
    return !descendantsOf(content, sourceId).has(targetId);
  };

  const resolveRowPosition = (event: DragEvent<HTMLButtonElement>): SidebarDropPosition => {
    const box = event.currentTarget.getBoundingClientRect();
    const ratio = box.height > 0 ? (event.clientY - box.top) / box.height : 0.5;
    if (ratio < 0.25) return "before";
    if (ratio > 0.75) return "after";
    return "inside";
  };

  return (
    <aside className="nb-sidebar fm-light" aria-label="Pages">
      <div className="nb-sidebar-head">
        <span className="nb-sidebar-title">Pages</span>
        {editable && (
          <Button size="xs" variant="ghost" onClick={() => onAddSubpage(openPageId)}>
            <Plus aria-hidden="true" /> Subpage
          </Button>
        )}
      </div>

      <nav className="nb-sidebar-list" aria-label="Notebook pages">
        {rows.map((row) => {
          const active = row.id === openPageId;
          const imgCount = imageCounts[row.id] ?? 0;
          const isDropTarget = dropHint?.targetId === row.id;
          return (
            <button
              key={row.id}
              type="button"
              className="nb-sidebar-row"
              draggable={editable}
              aria-current={active ? "page" : undefined}
              data-active={active ? "true" : undefined}
              data-drop={isDropTarget ? dropHint.position : undefined}
              style={{ paddingLeft: 12 + row.depth * 14 }}
              onClick={() => onSelectPage(row.id)}
              onDragStart={(event) => {
                if (!editable) return;
                event.dataTransfer.setData(NOTEBOOK_PAGE_DRAG_MIME, row.id);
                event.dataTransfer.setData("text/plain", row.page.title);
                event.dataTransfer.effectAllowed = "all";
                onStartDragPage(row.id);
              }}
              onDragEnd={() => {
                setDropHint(null);
                onEndDragPage();
              }}
              onDragOver={(event) => {
                if (!editable) return;
                const sourceId = draggingPageId ?? "";
                if (sourceId && !canDropOn(sourceId, row.id)) return;
                if (
                  !sourceId &&
                  !Array.from(event.dataTransfer?.types ?? []).includes(NOTEBOOK_PAGE_DRAG_MIME)
                ) {
                  return;
                }
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDropHint({ targetId: row.id, position: resolveRowPosition(event) });
              }}
              onDragLeave={() => {
                setDropHint((prev) => (prev?.targetId === row.id ? null : prev));
              }}
              onDrop={(event) => {
                if (!editable) return;
                event.preventDefault();
                const sourceId =
                  event.dataTransfer.getData(NOTEBOOK_PAGE_DRAG_MIME) || draggingPageId || "";
                const pos =
                  dropHint?.targetId === row.id ? dropHint.position : resolveRowPosition(event);
                setDropHint(null);
                onEndDragPage();
                if (!canDropOn(sourceId, row.id)) return;
                onMovePage(sourceId, row.id, pos);
              }}
            >
              <span className="nb-sidebar-row-title">{row.page.title}</span>
              {imgCount > 0 && (
                <span
                  className="nb-sidebar-img-count"
                  aria-label={`${imgCount} ${imgCount === 1 ? "image" : "images"}`}
                >
                  <ImageIcon className="nb-sidebar-img-icon" aria-hidden="true" />
                  {imgCount}
                </span>
              )}
            </button>
          );
        })}
      </nav>
    </aside>
  );
}
