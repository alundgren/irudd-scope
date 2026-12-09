import { useEffect, useMemo, useRef, type DragEvent } from "react";
import { ChevronDown, ChevronRight, File, Folder, FolderOpen, Link } from "lucide-react";
import type { FolderEntry, FolderListing } from "@irudd-scope/protocol/folder";
import {
  useVirtualTreeController,
  VIRTUAL_TREE_ROOT,
  VirtualTree,
  VirtualTreeItem,
  VirtualTreeSpacer,
  VirtualTreeViewport,
  type VirtualTreeRow,
} from "../../renderer/primitives/virtual-tree-react.tsx";
import type { FolderNameMatch } from "./contract.ts";

const ROW_HEIGHT = 26;
const OVERSCAN = 12;

export type FolderRow = {
  entry: FolderEntry;
  /** A row standing for an expanded folder whose contents are not loaded yet. */
  placeholder?: "loading" | "retrying" | "failed";
  depth: number;
  expanded: boolean;
  /** The selected file was deleted; it stays shown until another file is selected. */
  deleted: boolean;
  setSize: number;
  position: number;
};

function parent(path: string) {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

export function folderRows(
  listings: ReadonlyMap<string, FolderListing>,
  expanded: ReadonlySet<string>,
  selected: string | null,
  failed: ReadonlyMap<string, "retrying" | "failed"> = new Map(),
): FolderRow[] {
  const rows: FolderRow[] = [];
  const visit = (directory: string, depth: number) => {
    const listing = listings.get(directory);
    if (!listing) {
      if (directory)
        rows.push({
          entry: { name: "", path: `${directory}/`, kind: "other", ignored: false },
          placeholder: failed.get(directory) ?? "loading",
          depth,
          expanded: false,
          deleted: false,
          setSize: 1,
          position: 1,
        });
      return;
    }
    const entries: { entry: FolderEntry; deleted: boolean }[] = listing.entries.map((entry) => ({
      entry,
      deleted: false,
    }));
    if (
      selected &&
      parent(selected) === directory &&
      !listing.entries.some((entry) => entry.path === selected)
    )
      entries.push({
        entry: {
          name: selected.slice(directory ? directory.length + 1 : 0),
          path: selected,
          kind: "file",
          ignored: false,
        },
        deleted: true,
      });
    entries.forEach(({ entry, deleted }, index) => {
      const open = entry.kind === "directory" && expanded.has(entry.path);
      rows.push({
        entry,
        depth,
        expanded: open,
        deleted,
        setSize: entries.length,
        position: index + 1,
      });
      if (open) visit(entry.path, depth + 1);
    });
  };
  visit("", 1);
  return rows;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function filteredRows(
  matches: readonly FolderNameMatch[],
  collapsed: ReadonlySet<string>,
): FolderRow[] {
  const children = new Map<string, { directories: Set<string>; files: FolderEntry[] }>();
  const directory = (path: string) => {
    let entry = children.get(path);
    if (!entry) children.set(path, (entry = { directories: new Set(), files: [] }));
    return entry;
  };
  for (const match of matches) {
    const above = parent(match.path);
    directory(above).files.push({
      name: match.path.slice(above ? above.length + 1 : 0),
      path: match.path,
      kind: "file",
      ignored: match.ignored,
    });
    for (let path = above; path; path = parent(path)) directory(parent(path)).directories.add(path);
  }
  const rows: FolderRow[] = [];
  const visit = (path: string, depth: number) => {
    const entry = children.get(path);
    if (!entry) return;
    const name = (child: string) => child.slice(path ? path.length + 1 : 0);
    const entries: FolderEntry[] = [
      ...[...entry.directories]
        .map((child): FolderEntry => ({
          name: name(child),
          path: child,
          kind: "directory",
          ignored: false,
        }))
        .sort((a, b) => collator.compare(a.name, b.name)),
      ...entry.files.sort((a, b) => collator.compare(a.name, b.name)),
    ];
    entries.forEach((child, index) => {
      const open = child.kind === "directory" && !collapsed.has(child.path);
      rows.push({
        entry: child,
        depth,
        expanded: open,
        deleted: false,
        setSize: entries.length,
        position: index + 1,
      });
      if (open) visit(child.path, depth + 1);
    });
  };
  visit("", 1);
  return rows;
}

function RowIcon({ row }: { row: FolderRow }) {
  if (row.placeholder) return null;
  if (row.entry.kind === "symlink") return <Link aria-hidden="true" />;
  if (row.entry.kind === "directory")
    return row.expanded ? <FolderOpen aria-hidden="true" /> : <Folder aria-hidden="true" />;
  return <File aria-hidden="true" />;
}

function rowLabel(row: FolderRow, unsaved: boolean) {
  if (row.placeholder === "loading") return "Loading…";
  if (row.placeholder === "retrying") return "Could not read this folder. Retrying…";
  if (row.placeholder === "failed") return "Could not read this folder. Select to retry.";
  if (row.deleted) return `${row.entry.name}, deleted`;
  if (unsaved) return `${row.entry.name}, unsaved changes`;
  if (row.entry.kind === "symlink")
    return `${row.entry.name}, ${row.entry.link === "outside" ? "link outside this folder" : "link"}`;
  return row.entry.ignored ? `${row.entry.name}, ignored` : row.entry.name;
}

function dropFolder(row: FolderRow | undefined) {
  if (!row) return "";
  if (row.placeholder) return row.entry.path.slice(0, -1);
  return row.entry.kind === "directory" ? row.entry.path : parent(row.entry.path);
}

const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

export function FolderTree({
  tabId,
  rows,
  selected,
  unsaved,
  revealCount,
  onToggle,
  onSelect,
  onRetry,
  onDropFiles,
}: {
  tabId: string;
  rows: readonly FolderRow[];
  selected: string | null;
  unsaved: ReadonlySet<string>;
  revealCount: number;
  onToggle: (path: string, open: boolean) => void;
  onSelect: (path: string) => void;
  onRetry: (directory: string) => void;
  onDropFiles: (folder: string, files: File[]) => void;
}) {
  const controller = useVirtualTreeController();
  const rootRef = useRef<HTMLDivElement>(null);

  const { treeRows, rowByKey } = useMemo(() => {
    const map = new Map<string, FolderRow>();
    const list: VirtualTreeRow[] = rows.map((row) => {
      map.set(row.entry.path, row);
      const isDir = !row.placeholder && row.entry.kind === "directory";
      return {
        key: row.entry.path,
        label: row.placeholder ? rowLabel(row, false) : row.entry.name,
        level: row.depth,
        expandable: isDir,
        expanded: isDir ? row.expanded : undefined,
        disabled: row.placeholder ? row.placeholder !== "failed" : false,
        setSize: row.setSize,
        posInSet: row.position,
        placeholder: Boolean(row.placeholder),
      };
    });
    return { treeRows: list, rowByKey: map };
  }, [rows]);

  // Scroll to a file selected outside the tree once its row is loaded and the tree is visible.
  useEffect(() => {
    if (selected) controller.reveal(selected);
  }, [controller, selected, revealCount]);

  function rowAt(event: DragEvent) {
    const element = (event.target as Element).closest?.("[data-row-index]");
    return element ? rows[Number(element.getAttribute("data-row-index"))] : undefined;
  }

  function dragOver(event: DragEvent) {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    const folder = dropFolder(rowAt(event));
    controller.setDropTarget(folder === "" ? VIRTUAL_TREE_ROOT : folder);
  }

  return (
    <VirtualTree
      ref={rootRef}
      className="folder-tree"
      aria-label="Folder contents"
      rows={treeRows}
      rowHeight={ROW_HEIGHT}
      overscan={OVERSCAN}
      selected={selected}
      controller={controller}
      onToggle={(path, open) => onToggle(path, open)}
      onSelect={(path) => onSelect(path)}
      onActivate={(path) => {
        const row = rowByKey.get(path);
        if (row?.placeholder === "failed") onRetry(row.entry.path.slice(0, -1));
      }}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) {
          controller.setDropTarget(null);
        }
      }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        controller.setDropTarget(null);
        onDropFiles(dropFolder(rowAt(event)), [...event.dataTransfer.files]);
      }}
    >
      <VirtualTreeViewport className="folder-tree-viewport">
        {({ items }) => (
          <VirtualTreeSpacer>
            {items.map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              const { entry } = row;
              const expandable = !row.placeholder && entry.kind === "directory";
              return (
                <VirtualTreeItem
                  key={item.key}
                  value={item.key}
                  index={item.index}
                  start={item.start}
                  aria-label={rowLabel(row, unsaved.has(entry.path))}
                  title={
                    entry.kind === "symlink" && entry.link === "outside"
                      ? "This link points outside the folder and cannot be opened."
                      : entry.path
                  }
                  className="folder-row"
                  data-ignored={entry.ignored || undefined}
                  data-deleted={row.deleted || undefined}
                  data-placeholder={row.placeholder}
                  style={{
                    paddingLeft: `calc(${row.depth - 1} * var(--folder-indent) + var(--fm-space-2))`,
                  }}
                  onContextMenu={(event) => {
                    if (row.placeholder || row.deleted || entry.kind === "symlink") return;
                    event.preventDefault();
                    controller.focus(entry.path);
                    void window.scope.showFolderFileMenu({
                      tabId,
                      path: entry.path,
                      directory: entry.kind === "directory",
                    });
                  }}
                >
                  <span className="folder-row-chevron" aria-hidden="true">
                    {expandable && (row.expanded ? <ChevronDown /> : <ChevronRight />)}
                  </span>
                  <RowIcon row={row} />
                  <span className="folder-row-name">
                    {row.placeholder ? rowLabel(row, false) : entry.name}
                  </span>
                  {row.deleted && <small>Deleted</small>}
                  {!row.deleted && unsaved.has(entry.path) && <small>Edited</small>}
                </VirtualTreeItem>
              );
            })}
          </VirtualTreeSpacer>
        )}
      </VirtualTreeViewport>
    </VirtualTree>
  );
}
