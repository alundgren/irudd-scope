import type { FormEvent, ReactNode } from "react";
import { Download, History, OctagonAlert, Pencil, Save, Trash2 } from "lucide-react";
import type { VfsEntry } from "../../capabilities/vfs/types.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import { Textarea } from "../../renderer/components/ui/textarea.tsx";
import { FileViews, type FileContent } from "../../renderer/file-views.tsx";
import { hasPrimaryModifier } from "../../renderer/shortcuts.ts";
import { formatByteSize } from "./debug-console-model.ts";

export type FilePreviewState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | {
      readonly status: "too-large";
      readonly entry: VfsEntry;
      readonly limit: number;
    }
  | {
      readonly status: "loaded";
      readonly entry: VfsEntry;
      readonly bytes: Uint8Array;
      readonly content: FileContent;
      readonly editable: boolean;
    }
  | { readonly status: "error"; readonly message: string };

export function ConsoleFileEditor({
  entry,
  preview,
  showingStaging,
  busy,
  editing,
  draftText,
  renaming,
  renameValue,
  historyOpen,
  historySlot,
  onStartEditing,
  onDraftChange,
  onSaveEdit,
  onCancelEdit,
  onStartRename,
  onRenameValueChange,
  onRenameSubmit,
  onCancelRename,
  onExport,
  onToggleHistory,
  onDelete,
  onQuickCreate,
}: {
  entry: VfsEntry;
  preview: FilePreviewState;
  showingStaging: boolean;
  busy: boolean;
  editing: boolean;
  draftText: string;
  renaming: boolean;
  renameValue: string;
  historyOpen: boolean;
  historySlot: ReactNode;
  onStartEditing: () => void;
  onDraftChange: (value: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onStartRename: () => void;
  onRenameValueChange: (value: string) => void;
  onRenameSubmit: (event: FormEvent) => void;
  onCancelRename: () => void;
  onExport: () => void;
  onToggleHistory: () => void;
  onDelete: () => void;
  onQuickCreate: (mode: "file" | "folder") => void;
}) {
  return (
    <>
      <header className="app-console-vfs-header">
        <div className="app-console-vfs-title">
          <span className="app-console-vfs-path fm-mono">{entry.path}</span>
          {!entry.folder && (
            <span className="app-console-vfs-meta fm-mono">
              v{entry.version} · {formatByteSize(entry.size)}
            </span>
          )}
        </div>
        <div className="app-console-vfs-toolbar">
          {!showingStaging &&
            !entry.folder &&
            !editing &&
            preview.status === "loaded" &&
            preview.editable && (
              <Button size="xs" variant="ghost" disabled={busy} onClick={onStartEditing}>
                <Pencil aria-hidden="true" /> Edit
              </Button>
            )}
          {!showingStaging && editing && (
            <>
              <Button size="xs" disabled={busy} onClick={onSaveEdit}>
                <Save aria-hidden="true" /> Save
              </Button>
              <Button size="xs" variant="outline" disabled={busy} onClick={onCancelEdit}>
                Cancel
              </Button>
            </>
          )}
          {!showingStaging && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={onStartRename}>
              Rename
            </Button>
          )}
          {!showingStaging && !entry.folder && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={onExport}>
              <Download aria-hidden="true" /> Export
            </Button>
          )}
          {!showingStaging && (
            <Button
              size="xs"
              variant={historyOpen ? "default" : "ghost"}
              aria-pressed={historyOpen}
              onClick={onToggleHistory}
            >
              <History aria-hidden="true" /> History
            </Button>
          )}
          {!showingStaging && (
            <Button
              size="xs"
              variant="destructive"
              disabled={busy}
              aria-label={`Delete ${entry.path}`}
              onClick={onDelete}
            >
              <Trash2 aria-hidden="true" /> Delete
            </Button>
          )}
        </div>
      </header>

      {renaming && (
        <form
          className="app-console-vfs-inline-form app-console-vfs-rename-form"
          onSubmit={onRenameSubmit}
        >
          <Input
            aria-label="Rename entry"
            value={renameValue}
            onChange={(event) => onRenameValueChange(event.target.value)}
          />
          <Button size="xs" type="submit" disabled={busy || !renameValue.trim()}>
            Save name
          </Button>
          <Button size="xs" variant="outline" type="button" onClick={onCancelRename}>
            Cancel
          </Button>
        </form>
      )}

      <div className="app-console-vfs-body">
        <div className="app-console-vfs-preview">
          {entry.folder ? (
            <div className="app-console-empty" role="status">
              <p>Folder {entry.path}</p>
              <div className="app-console-folder-quick-actions">
                <Button size="xs" variant="outline" onClick={() => onQuickCreate("file")}>
                  New file here
                </Button>
                <Button size="xs" variant="outline" onClick={() => onQuickCreate("folder")}>
                  New folder here
                </Button>
              </div>
            </div>
          ) : editing ? (
            <Textarea
              className="app-console-vfs-editor fm-mono"
              aria-label="Edit file contents"
              value={draftText}
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (hasPrimaryModifier(event.nativeEvent) && event.key.toLowerCase() === "s") {
                  event.preventDefault();
                  onSaveEdit();
                }
              }}
            />
          ) : preview.status === "loading" ? (
            <p className="app-console-empty" role="status">
              Reading file…
            </p>
          ) : preview.status === "too-large" ? (
            <div className="app-console-empty" role="status">
              <p>
                File is too large to preview ({formatByteSize(preview.entry.size)}; limit{" "}
                {formatByteSize(preview.limit)}).
              </p>
              <Button size="xs" disabled={busy} onClick={onExport}>
                <Download aria-hidden="true" /> Export
              </Button>
            </div>
          ) : preview.status === "error" ? (
            <div className="fm-notice fm-notice--failure app-console-notice" role="alert">
              <OctagonAlert aria-hidden="true" />
              <span>{preview.message}</span>
            </div>
          ) : preview.status === "loaded" ? (
            <FileViews
              content={preview.content}
              fallback={
                <div className="app-console-empty" role="status">
                  <p>
                    Binary file ({formatByteSize(preview.entry.size)}) cannot be previewed. Save a
                    copy to your computer to open it.
                  </p>
                  <Button size="xs" disabled={busy} onClick={onExport}>
                    <Download aria-hidden="true" /> Export
                  </Button>
                </div>
              }
            />
          ) : null}
        </div>

        {historySlot}
      </div>
    </>
  );
}
