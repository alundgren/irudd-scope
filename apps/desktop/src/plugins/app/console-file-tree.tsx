import type { FormEvent, ReactNode } from "react";
import {
  ChevronDown,
  ChevronRight,
  File,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  OctagonAlert,
  RotateCcw,
} from "lucide-react";
import type { VfsDeletedEntry, VfsEntry } from "../../capabilities/vfs/types.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import { formatActorLabel, formatByteSize, formatTimestamp } from "./debug-console-model.ts";

export type ConsoleCreateMode = "file" | "folder" | null;

export function ConsoleFileTree({
  visibleRows,
  loading,
  treeError,
  selectedId,
  collapsed,
  stats,
  busy,
  stagingActive,
  showingStaging,
  createMode,
  createName,
  baseDirForCreate,
  recentDeletes,
  checkpointsSlot,
  onStartCreate,
  onCreateNameChange,
  onCancelCreate,
  onCreateSubmit,
  onToggleStaging,
  onToggleFolder,
  onSelectEntry,
  onRestoreDeleted,
}: {
  visibleRows: readonly { readonly entry: VfsEntry; readonly depth: number }[];
  loading: boolean;
  treeError: string;
  selectedId: number | null;
  collapsed: ReadonlySet<string>;
  stats: { readonly files: number; readonly bytes: number };
  busy: boolean;
  stagingActive: boolean;
  showingStaging: boolean;
  createMode: ConsoleCreateMode;
  createName: string;
  baseDirForCreate: string;
  recentDeletes: readonly VfsDeletedEntry[];
  checkpointsSlot: ReactNode;
  onStartCreate: (mode: "file" | "folder") => void;
  onCreateNameChange: (value: string) => void;
  onCancelCreate: () => void;
  onCreateSubmit: (event: FormEvent) => void;
  onToggleStaging: () => void;
  onToggleFolder: (path: string) => void;
  onSelectEntry: (id: number) => void;
  onRestoreDeleted: (item: VfsDeletedEntry) => void;
}) {
  return (
    <div className="app-console-vfs-sidebar">
      <div className="app-console-vfs-actions">
        <Button
          size="xs"
          variant="ghost"
          disabled={busy || showingStaging}
          onClick={() => onStartCreate("file")}
        >
          <FilePlus aria-hidden="true" /> New file
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy || showingStaging}
          onClick={() => onStartCreate("folder")}
        >
          <FolderPlus aria-hidden="true" /> New folder
        </Button>
        {stagingActive && (
          <Button
            size="xs"
            variant={showingStaging ? "secondary" : "outline"}
            onClick={onToggleStaging}
          >
            {showingStaging ? "Staging copy" : "Live files"}
          </Button>
        )}
        <span className="app-console-vfs-usage fm-mono">
          {stats.files} {stats.files === 1 ? "file" : "files"} · {formatByteSize(stats.bytes)}
        </span>
      </div>

      {createMode && (
        <form className="app-console-vfs-inline-form" onSubmit={onCreateSubmit}>
          <Input
            aria-label={createMode === "folder" ? "New folder path" : "New file path"}
            placeholder={
              createMode === "folder"
                ? `Folder name in ${baseDirForCreate}`
                : `File name in ${baseDirForCreate}`
            }
            value={createName}
            onChange={(event) => onCreateNameChange(event.target.value)}
          />
          <Button size="xs" type="submit" disabled={busy || !createName.trim()}>
            Create
          </Button>
          <Button size="xs" variant="outline" type="button" onClick={onCancelCreate}>
            Cancel
          </Button>
        </form>
      )}

      {treeError && (
        <div className="fm-notice fm-notice--failure app-console-notice" role="alert">
          <OctagonAlert aria-hidden="true" />
          <span>{treeError}</span>
        </div>
      )}

      <div className="app-console-vfs-tree" role="tree" aria-label="App files">
        {loading ? (
          <p className="app-console-empty" role="status">
            Loading app files…
          </p>
        ) : visibleRows.length === 0 ? (
          <p className="app-console-empty" role="status">
            No files yet.
          </p>
        ) : (
          visibleRows.map(({ entry, depth }) => {
            const isSelected = entry.id === selectedId;
            const isCollapsed = entry.folder && collapsed.has(entry.path);
            return (
              <div
                key={entry.id}
                role="treeitem"
                aria-selected={isSelected}
                aria-expanded={entry.folder ? !isCollapsed : undefined}
                className={`app-console-tree-row${isSelected ? " app-console-tree-row--selected" : ""}`}
                style={{ paddingLeft: `${8 + depth * 14}px` }}
              >
                {entry.folder ? (
                  <button
                    type="button"
                    className="app-console-tree-toggle"
                    aria-label={isCollapsed ? `Expand ${entry.name}` : `Collapse ${entry.name}`}
                    onClick={() => onToggleFolder(entry.path)}
                  >
                    {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  </button>
                ) : (
                  <span className="app-console-tree-spacer" aria-hidden="true" />
                )}
                <button
                  type="button"
                  className="app-console-tree-select"
                  data-vfs-path={entry.path}
                  onClick={() => onSelectEntry(entry.id)}
                >
                  {entry.folder ? (
                    isCollapsed ? (
                      <Folder size={14} aria-hidden="true" />
                    ) : (
                      <FolderOpen size={14} aria-hidden="true" />
                    )
                  ) : (
                    <File size={14} aria-hidden="true" />
                  )}
                  <span className="app-console-tree-name fm-mono">{entry.name}</span>
                  {!entry.folder && (
                    <span className="app-console-tree-size fm-mono">
                      {formatByteSize(entry.size)}
                    </span>
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>

      {checkpointsSlot}

      <section className="app-console-vfs-deleted" aria-label="Recently deleted files">
        <header className="app-console-section-head">
          <span className="app-console-section-title">
            Recently deleted ({recentDeletes.length})
          </span>
        </header>
        {recentDeletes.length === 0 ? (
          <p className="app-console-deleted-empty">No recently deleted files.</p>
        ) : (
          <ul className="app-console-deleted-list">
            {recentDeletes.map((item) => (
              <li key={`${item.id}:${item.deleteRevisionId}`} className="app-console-deleted-row">
                <div className="app-console-deleted-meta">
                  <span className="app-console-deleted-path fm-mono" title={item.path}>
                    {item.path}
                  </span>
                  <span className="app-console-deleted-sub">
                    {formatActorLabel(item.author)} · {formatTimestamp(item.deletedAt)}
                    {item.folder && item.itemCount > 1 ? ` · ${item.itemCount} items` : ""}
                  </span>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  aria-label={`Restore ${item.path}`}
                  onClick={() => onRestoreDeleted(item)}
                >
                  <RotateCcw aria-hidden="true" /> Restore
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
