import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  File,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  OctagonAlert,
  Pencil,
  RotateCcw,
  Save,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import type {
  AppCheckpointSummary,
  AppMigrationStatus,
  MigrationDryRunResult,
} from "../../capabilities/migrations/contract.ts";
import { joinPath, parentPath } from "../../capabilities/vfs/paths.ts";
import type {
  VfsDeletedEntry,
  VfsEntry,
  VfsRevision,
  VfsSnapshot,
} from "../../capabilities/vfs/types.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import { Textarea } from "../../renderer/components/ui/textarea.tsx";
import { FileViews, type FileContent } from "../../renderer/file-views.tsx";
import { hasPrimaryModifier } from "../../renderer/shortcuts.ts";
import {
  applyVfsChangeEvent,
  buildVisibleVfsRows,
  formatActorLabel,
  formatByteSize,
  formatTimestamp,
  vfsPreviewKind,
  vfsPreviewReadLimit,
} from "./debug-console-model.ts";
import { DiffPathList, formatDiffSummary } from "./migration-banner.tsx";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const LIVE_PREVIEW_RELOAD_DEBOUNCE_MS = 150;

type FilePreviewState =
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

type CreateMode = "file" | "folder" | null;

export function ConsoleFilesTab({
  tabId,
  migrationStatus = null,
  dryRunResult = null,
  migrationBusy = false,
  onStartStaging,
  onApplyStaging,
  onDiscardStaging,
  onRequestRestoreCheckpoint,
  onRequestDeleteCheckpoint,
}: {
  tabId: string;
  migrationStatus?: AppMigrationStatus | null;
  dryRunResult?: Extract<MigrationDryRunResult, { ok: true }> | null;
  migrationBusy?: boolean;
  onStartStaging?: () => void;
  onApplyStaging?: () => void;
  onDiscardStaging?: () => void;
  onRequestRestoreCheckpoint?: (checkpoint: AppCheckpointSummary) => void;
  onRequestDeleteCheckpoint?: (checkpoint: AppCheckpointSummary) => void;
}) {
  const [snapshot, setSnapshot] = useState<VfsSnapshot>({ seq: 0, entries: [] });
  const [recentDeletes, setRecentDeletes] = useState<VfsDeletedEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [treeError, setTreeError] = useState("");
  const [viewingStaging, setViewingStaging] = useState(false);
  const staging = migrationStatus?.staging ?? null;
  const showingStaging = Boolean(staging?.active && viewingStaging);

  useEffect(() => {
    if (staging?.active) setViewingStaging(true);
    else setViewingStaging(false);
  }, [staging?.active]);
  const [actionNotice, setActionNotice] = useState<{
    readonly kind: "failure" | "warning" | "info";
    readonly text: string;
    readonly canReload?: boolean;
    readonly pendingSwitchId?: number;
  } | null>(null);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [preview, setPreview] = useState<FilePreviewState>({ status: "idle" });

  // Inline create state
  const [createMode, setCreateMode] = useState<CreateMode>(null);
  const [createName, setCreateName] = useState("");
  const [busy, setBusy] = useState(false);

  // Inline text edit state
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [initialDraftText, setInitialDraftText] = useState("");
  const [editVersion, setEditVersion] = useState<number>(0);
  const dirty = editing && draftText !== initialDraftText;

  // Inline rename state
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");

  // Per-file revision history
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<VfsRevision[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const activeEntries = useMemo(
    () => (showingStaging && staging ? staging.entries : snapshot.entries),
    [showingStaging, staging, snapshot.entries],
  );
  const selectedEntry = useMemo(
    () => activeEntries.find((entry) => entry.id === selectedId) ?? null,
    [activeEntries, selectedId],
  );
  const snapshotRef = useRef<VfsSnapshot>({ seq: 0, entries: [] });
  const activeTabIdRef = useRef(tabId);
  activeTabIdRef.current = tabId;
  const selectedRef = useRef<VfsEntry | null>(null);
  selectedRef.current = selectedEntry;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const historyOpenRef = useRef(historyOpen);
  historyOpenRef.current = historyOpen;
  const pendingEditIdRef = useRef<number | null>(null);
  const loadGenRef = useRef(0);
  const historyGenRef = useRef(0);
  const liveReloadTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingLiveReloadRef = useRef<VfsEntry | null>(null);

  const cancelLiveReload = useCallback(() => {
    if (liveReloadTimerRef.current !== undefined) {
      clearTimeout(liveReloadTimerRef.current);
      liveReloadTimerRef.current = undefined;
    }
    pendingLiveReloadRef.current = null;
  }, []);

  const loadSnapshot = useCallback(async () => {
    setTreeError("");
    const result = await window.scope.appVfsSnapshot(tabId);
    if (activeTabIdRef.current !== tabId) return;
    if (!result.ok) {
      setTreeError(result.error);
      setLoading(false);
      return;
    }
    if (result.result.seq < snapshotRef.current.seq) {
      setLoading(false);
      return;
    }
    snapshotRef.current = result.result;
    setSnapshot(result.result);
    setLoading(false);
  }, [tabId]);

  const loadDeletes = useCallback(async () => {
    const result = await window.scope.appVfsRecentDeletes(tabId);
    if (activeTabIdRef.current !== tabId) return;
    if (result.ok) setRecentDeletes(result.result);
  }, [tabId]);

  const loadFilePreview = useCallback(
    async (entry: VfsEntry) => {
      const gen = ++loadGenRef.current;
      if (entry.folder) {
        setPreview({ status: "idle" });
        return;
      }
      const { limit } = vfsPreviewReadLimit(entry.path);
      if (entry.size > limit) {
        setPreview({ status: "too-large", entry, limit });
        return;
      }
      setPreview({ status: "loading" });
      const result = showingStaging
        ? await window.scope.appMigrationStagingRead({ tabId, ref: { id: entry.id }, limit })
        : await window.scope.appVfsRead({ tabId, ref: { id: entry.id }, limit });
      if (gen !== loadGenRef.current || activeTabIdRef.current !== tabId) return;
      if (!result.ok) {
        if (result.code === "FileTooLarge") {
          setPreview({ status: "too-large", entry, limit });
          return;
        }
        setPreview({ status: "error", message: result.error });
        return;
      }
      const { entry: fresh, bytes } = result.result;
      const detected = vfsPreviewKind(fresh.path, bytes);
      setPreview({
        status: "loaded",
        entry: fresh,
        bytes,
        editable: detected.editable,
        content: {
          bytes,
          kind: detected.kind,
          mediaType: detected.mediaType,
          title: fresh.name,
          fileName: fresh.name,
          version: `${fresh.id}:${fresh.version}:${fresh.modified}`,
        },
      });
    },
    [tabId, showingStaging],
  );

  const loadHistory = useCallback(
    async (entryId: number) => {
      const gen = ++historyGenRef.current;
      setHistoryLoading(true);
      const result = await window.scope.appVfsHistory({ tabId, ref: { id: entryId } });
      if (gen !== historyGenRef.current || activeTabIdRef.current !== tabId) return;
      setHistoryLoading(false);
      if (result.ok) setHistoryItems([...result.result].reverse());
    },
    [tabId],
  );

  const scheduleLiveReload = useCallback(
    (entry: VfsEntry) => {
      pendingLiveReloadRef.current = entry;
      if (liveReloadTimerRef.current !== undefined) {
        clearTimeout(liveReloadTimerRef.current);
      }
      liveReloadTimerRef.current = setTimeout(() => {
        liveReloadTimerRef.current = undefined;
        const latest = pendingLiveReloadRef.current;
        pendingLiveReloadRef.current = null;
        if (!latest || activeTabIdRef.current !== tabId) return;
        if (selectedRef.current?.id !== latest.id || editingRef.current) return;
        void loadFilePreview(latest);
        if (historyOpenRef.current) void loadHistory(latest.id);
      }, LIVE_PREVIEW_RELOAD_DEBOUNCE_MS);
    },
    [tabId, loadFilePreview, loadHistory],
  );

  useEffect(() => {
    let active = true;
    activeTabIdRef.current = tabId;
    cancelLiveReload();
    loadGenRef.current += 1;
    historyGenRef.current += 1;
    const emptySnapshot: VfsSnapshot = { seq: 0, entries: [] };
    snapshotRef.current = emptySnapshot;
    setSnapshot(emptySnapshot);
    setLoading(true);
    setTreeError("");
    setSelectedId(null);
    setEditing(false);
    setDraftText("");
    setInitialDraftText("");
    setRenaming(false);
    setHistoryOpen(false);
    setHistoryItems([]);
    setActionNotice(null);

    const stopChanges = window.scope.onAppVfsChanged((payload) => {
      if (!active || payload.tabId !== tabId) return;
      const applied = applyVfsChangeEvent(snapshotRef.current, payload.event);
      const nextSnapshot: VfsSnapshot = { seq: applied.seq, entries: applied.entries };
      snapshotRef.current = nextSnapshot;
      setSnapshot(nextSnapshot);
      if (applied.needsReload) void loadSnapshot();

      const currentSelected = selectedRef.current;
      const change = payload.event.change;
      if (currentSelected) {
        if (
          change.kind === "deleted" &&
          (change.id === currentSelected.id ||
            (change.folder && currentSelected.path.startsWith(`${change.path}/`)))
        ) {
          cancelLiveReload();
          loadGenRef.current += 1;
          setSelectedId(null);
          setEditing(false);
          setDraftText("");
          setInitialDraftText("");
          setRenaming(false);
          setPreview({ status: "idle" });
        } else if (
          (change.kind === "written" || change.kind === "moved") &&
          change.entry.id === currentSelected.id
        ) {
          if (editingRef.current) {
            cancelLiveReload();
            setActionNotice({
              kind: "warning",
              text: `This file was updated to v${change.entry.version} while you were editing. Saving will check for conflicts.`,
              canReload: true,
            });
            if (historyOpenRef.current) void loadHistory(change.entry.id);
          } else {
            scheduleLiveReload(change.entry);
          }
        }
      }
    });

    const stopDeleted = window.scope.onAppVfsDeletedChanged((payload) => {
      if (!active || payload.tabId !== tabId) return;
      void loadDeletes();
    });

    void Promise.all([loadSnapshot(), loadDeletes()]);

    return () => {
      active = false;
      cancelLiveReload();
      loadGenRef.current += 1;
      historyGenRef.current += 1;
      stopChanges();
      stopDeleted();
    };
  }, [tabId, cancelLiveReload, loadSnapshot, loadDeletes, loadHistory, scheduleLiveReload]);

  useEffect(() => {
    cancelLiveReload();
    setRenaming(false);
    setActionNotice(null);
    if (!selectedEntry) {
      loadGenRef.current += 1;
      setEditing(false);
      setDraftText("");
      setInitialDraftText("");
      setPreview({ status: "idle" });
      setHistoryItems([]);
      return;
    }
    if (pendingEditIdRef.current === selectedEntry.id && !selectedEntry.folder) {
      pendingEditIdRef.current = null;
      setEditing(true);
      setDraftText("");
      setInitialDraftText("");
      setEditVersion(selectedEntry.version);
    } else {
      setEditing(false);
      setDraftText("");
      setInitialDraftText("");
    }
    if (!selectedEntry.folder) {
      void loadFilePreview(selectedEntry);
    } else {
      loadGenRef.current += 1;
      setPreview({ status: "idle" });
    }
  }, [selectedEntry?.id, selectedEntry?.folder, cancelLiveReload, loadFilePreview]);

  useEffect(() => {
    if (historyOpen && selectedEntry) {
      void loadHistory(selectedEntry.id);
    }
  }, [historyOpen, selectedEntry?.id, loadHistory]);

  const visibleRows = useMemo(
    () => buildVisibleVfsRows(activeEntries, collapsed),
    [activeEntries, collapsed],
  );

  const stats = useMemo(() => {
    let files = 0;
    let bytes = 0;
    for (const entry of activeEntries) {
      if (!entry.folder) {
        files += 1;
        bytes += entry.size;
      }
    }
    return { files, bytes };
  }, [activeEntries]);

  const baseDirForCreate = useMemo(() => {
    if (!selectedEntry) return "/";
    if (selectedEntry.folder) return selectedEntry.path;
    return parentPath(selectedEntry.path) ?? "/";
  }, [selectedEntry]);

  const toggleFolder = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  async function handleCreateSubmit(event: React.FormEvent) {
    event.preventDefault();
    const raw = createName.trim();
    if (!raw || !createMode) return;
    setBusy(true);
    setActionNotice(null);
    try {
      const targetPath = raw.startsWith("/") ? raw : joinPath(baseDirForCreate, raw);
      const op =
        createMode === "folder"
          ? { op: "mkdir", path: targetPath, parents: true }
          : {
              op: "write",
              ref: targetPath,
              bytes: new Uint8Array(0),
              ifVersion: null,
              parents: true,
            };
      const result = await window.scope.appVfsApply({ tabId, ops: [op] });
      if (!result.ok) {
        setActionNotice({ kind: "failure", text: result.error });
        return;
      }
      setCreateMode(null);
      setCreateName("");
      await loadSnapshot();
      const created = result.result.results[0];
      if (created) {
        if (dirty && selectedEntry) {
          setActionNotice({
            kind: "warning",
            text: `Created ${created.path}. Save or discard edits to ${selectedEntry.path} before switching.`,
            pendingSwitchId: created.id,
          });
        } else {
          if (!created.folder) {
            pendingEditIdRef.current = created.id;
          }
          setSelectedId(created.id);
        }
      }
    } catch (failure) {
      setActionNotice({
        kind: "failure",
        text: failure instanceof Error ? failure.message : "Could not create item.",
      });
    } finally {
      setBusy(false);
    }
  }

  function handleSelectEntry(nextId: number) {
    if (nextId === selectedId) return;
    if (dirty && selectedEntry) {
      setActionNotice({
        kind: "warning",
        text: `You have unsaved edits to ${selectedEntry.path}. Save or discard them before switching.`,
        pendingSwitchId: nextId,
      });
      return;
    }
    setSelectedId(nextId);
  }

  function handleDiscardAndSwitch(nextId: number) {
    setEditing(false);
    setDraftText("");
    setInitialDraftText("");
    setActionNotice(null);
    setSelectedId(nextId);
  }

  function startEditing() {
    if (preview.status !== "loaded" || !preview.editable) return;
    cancelLiveReload();
    const decoded = textDecoder.decode(preview.bytes);
    setInitialDraftText(decoded);
    setDraftText(decoded);
    setEditVersion(preview.entry.version);
    setEditing(true);
    setActionNotice(null);
  }

  async function handleSaveEdit(switchToId?: number) {
    if (!selectedEntry || selectedEntry.folder || !editing) return;
    setBusy(true);
    setActionNotice(null);
    try {
      const result = await window.scope.appVfsApply({
        tabId,
        ops: [
          {
            op: "write",
            ref: selectedEntry.path,
            bytes: textEncoder.encode(draftText),
            ifVersion: editVersion,
            parents: false,
          },
        ],
      });
      if (!result.ok) {
        if (result.code === "VersionConflict") {
          setActionNotice({
            kind: "failure",
            text: `Version conflict: "${selectedEntry.path}" changed since you started editing (expected v${editVersion}). Reload the latest version before saving again.`,
            canReload: true,
          });
        } else {
          setActionNotice({ kind: "failure", text: result.error });
        }
        return;
      }
      const updated = result.result.results[0];
      setEditing(false);
      setInitialDraftText(draftText);
      setActionNotice(null);
      if (switchToId !== undefined) {
        setSelectedId(switchToId);
      } else if (updated) {
        await loadFilePreview(updated);
        if (historyOpen) await loadHistory(updated.id);
      }
    } catch (failure) {
      setActionNotice({
        kind: "failure",
        text: failure instanceof Error ? failure.message : "Could not save file.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleReloadLatest() {
    if (!selectedEntry || selectedEntry.folder) return;
    setEditing(false);
    setDraftText("");
    setInitialDraftText("");
    setActionNotice(null);
    await loadFilePreview(selectedEntry);
    if (historyOpen) await loadHistory(selectedEntry.id);
  }

  async function handleRenameSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedEntry) return;
    const nextName = renameValue.trim();
    if (!nextName || nextName === selectedEntry.name) {
      setRenaming(false);
      return;
    }
    setBusy(true);
    setActionNotice(null);
    try {
      const result = await window.scope.appVfsApply({
        tabId,
        ops: [{ op: "rename", ref: { id: selectedEntry.id }, name: nextName }],
      });
      if (!result.ok) {
        setActionNotice({ kind: "failure", text: result.error });
        return;
      }
      setRenaming(false);
      await loadSnapshot();
      const renamed = result.result.results[0];
      if (renamed && !renamed.folder) {
        await loadFilePreview(renamed);
      }
      if (historyOpen) await loadHistory(selectedEntry.id);
    } catch (failure) {
      setActionNotice({
        kind: "failure",
        text: failure instanceof Error ? failure.message : "Could not rename item.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteSelected() {
    if (!selectedEntry) return;
    setBusy(true);
    setActionNotice(null);
    try {
      const result = await window.scope.appVfsApply({
        tabId,
        ops: [
          {
            op: "remove",
            ref: { id: selectedEntry.id },
            recursive: selectedEntry.folder,
            ...(selectedEntry.folder ? {} : { ifVersion: selectedEntry.version }),
          },
        ],
      });
      if (!result.ok) {
        setActionNotice({ kind: "failure", text: result.error });
        return;
      }
      cancelLiveReload();
      loadGenRef.current += 1;
      setSelectedId(null);
      setEditing(false);
      setDraftText("");
      setInitialDraftText("");
      setRenaming(false);
      await Promise.all([loadSnapshot(), loadDeletes()]);
    } catch (failure) {
      setActionNotice({
        kind: "failure",
        text: failure instanceof Error ? failure.message : "Could not delete item.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleExportSelected() {
    if (!selectedEntry || selectedEntry.folder) return;
    setBusy(true);
    setActionNotice(null);
    try {
      const result = await window.scope.appVfsExport({ tabId, ref: { id: selectedEntry.id } });
      if (!result.ok) {
        setActionNotice({ kind: "failure", text: result.error });
      }
    } catch (failure) {
      setActionNotice({
        kind: "failure",
        text: failure instanceof Error ? failure.message : "Could not export file.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleRestoreDeleted(item: VfsDeletedEntry) {
    setBusy(true);
    setActionNotice(null);
    try {
      const result = await window.scope.appVfsApply({
        tabId,
        ops: [{ op: "restore", id: item.id }],
      });
      if (!result.ok) {
        setActionNotice({ kind: "failure", text: result.error });
        return;
      }
      await Promise.all([loadSnapshot(), loadDeletes()]);
      const restored = result.result.results[0];
      if (restored && !dirty) setSelectedId(restored.id);
    } catch (failure) {
      setActionNotice({
        kind: "failure",
        text: failure instanceof Error ? failure.message : "Could not restore deleted item.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="app-console-files" data-testid="console-files-tab">
      <div className="app-console-vfs-sidebar">
        <div className="app-console-vfs-actions">
          <Button
            size="xs"
            variant="ghost"
            disabled={busy || showingStaging}
            onClick={() => {
              setCreateMode("file");
              setCreateName("");
              setActionNotice(null);
            }}
          >
            <FilePlus aria-hidden="true" /> New file
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy || showingStaging}
            onClick={() => {
              setCreateMode("folder");
              setCreateName("");
              setActionNotice(null);
            }}
          >
            <FolderPlus aria-hidden="true" /> New folder
          </Button>
          {staging?.active && (
            <Button
              size="xs"
              variant={showingStaging ? "secondary" : "outline"}
              onClick={() => {
                setSelectedId(null);
                setViewingStaging((prev) => !prev);
              }}
            >
              {showingStaging ? "Staging copy" : "Live files"}
            </Button>
          )}
          <span className="app-console-vfs-usage fm-mono">
            {stats.files} {stats.files === 1 ? "file" : "files"} · {formatByteSize(stats.bytes)}
          </span>
        </div>

        {createMode && (
          <form
            className="app-console-vfs-inline-form"
            onSubmit={(e) => void handleCreateSubmit(e)}
          >
            <Input
              aria-label={createMode === "folder" ? "New folder path" : "New file path"}
              placeholder={
                createMode === "folder"
                  ? `Folder name in ${baseDirForCreate}`
                  : `File name in ${baseDirForCreate}`
              }
              value={createName}
              onChange={(event) => setCreateName(event.target.value)}
            />
            <Button size="xs" type="submit" disabled={busy || !createName.trim()}>
              Create
            </Button>
            <Button
              size="xs"
              variant="outline"
              type="button"
              onClick={() => {
                setCreateMode(null);
                setCreateName("");
              }}
            >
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
                      onClick={() => toggleFolder(entry.path)}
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
                    onClick={() => handleSelectEntry(entry.id)}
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

        <section className="app-console-vfs-checkpoints" aria-label="Migration checkpoints">
          <header className="app-console-section-head">
            <span className="app-console-section-title">
              Checkpoints ({migrationStatus?.checkpoints.length ?? 0})
            </span>
            {!staging?.active && onStartStaging && (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy || migrationBusy}
                onClick={onStartStaging}
              >
                <Copy aria-hidden="true" /> Copy for agent
              </Button>
            )}
          </header>
          {!migrationStatus || migrationStatus.checkpoints.length === 0 ? (
            <p className="app-console-deleted-empty">
              No checkpoints saved yet. Data migrations save paired snapshots automatically.
            </p>
          ) : (
            <ul className="app-console-deleted-list" data-testid="console-checkpoints-list">
              {migrationStatus.checkpoints.map((cp) => (
                <li key={cp.id} className="app-console-deleted-row">
                  <div className="app-console-deleted-meta">
                    <span className="app-console-deleted-path" title={cp.label}>
                      {cp.label}
                    </span>
                    <span className="app-console-deleted-sub fm-mono">
                      data v{cp.dataVersion} · {cp.fileCount}{" "}
                      {cp.fileCount === 1 ? "file" : "files"} · {formatTimestamp(cp.createdAt)}
                    </span>
                  </div>
                  {(onRequestRestoreCheckpoint || onRequestDeleteCheckpoint) && (
                    <div className="app-console-checkpoint-actions">
                      {onRequestRestoreCheckpoint && (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy || migrationBusy}
                          aria-label={`Restore checkpoint ${cp.label}`}
                          onClick={() => onRequestRestoreCheckpoint(cp)}
                        >
                          <RotateCcw aria-hidden="true" /> Restore
                        </Button>
                      )}
                      {onRequestDeleteCheckpoint && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={busy || migrationBusy}
                          aria-label={`Delete checkpoint ${cp.label}`}
                          title="Delete checkpoint"
                          onClick={() => onRequestDeleteCheckpoint(cp)}
                        >
                          <Trash2 aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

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
                    onClick={() => void handleRestoreDeleted(item)}
                  >
                    <RotateCcw aria-hidden="true" /> Restore
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="app-console-vfs-detail">
        {staging?.active && (
          <div className="app-console-staging-panel" data-testid="console-staging-diff">
            <div className="app-console-staging-head">
              <span className="app-console-staging-badge">Staging migration copy</span>
              <span className="app-console-staging-summary fm-mono">
                {formatDiffSummary(staging.diff)}
              </span>
              <div className="app-console-staging-actions">
                {onApplyStaging && (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={busy || migrationBusy}
                    onClick={onApplyStaging}
                  >
                    Apply migration copy
                  </Button>
                )}
                {onDiscardStaging && (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || migrationBusy}
                    onClick={onDiscardStaging}
                  >
                    Discard copy
                  </Button>
                )}
              </div>
            </div>
            <DiffPathList diff={staging.diff} maxItems={10} />
          </div>
        )}

        {dryRunResult && !staging?.active && (
          <div className="app-console-staging-panel" data-testid="console-dry-run-diff">
            <div className="app-console-staging-head">
              <span className="app-console-staging-badge">
                Dry run (v{dryRunResult.fromVersion} → v{dryRunResult.toVersion})
              </span>
              <span className="app-console-staging-summary fm-mono">
                Smoke-boot OK · {formatDiffSummary(dryRunResult.diff)}
              </span>
            </div>
            <DiffPathList diff={dryRunResult.diff} maxItems={10} />
          </div>
        )}

        {actionNotice && (
          <div
            className={`fm-notice ${
              actionNotice.kind === "failure"
                ? "fm-notice--failure"
                : actionNotice.kind === "warning"
                  ? "fm-notice--warning"
                  : ""
            } app-console-notice`}
            role="alert"
          >
            {actionNotice.kind === "failure" ? (
              <OctagonAlert aria-hidden="true" />
            ) : (
              <TriangleAlert aria-hidden="true" />
            )}
            <span className="app-console-notice-text">{actionNotice.text}</span>
            <span className="app-console-notice-actions">
              {actionNotice.canReload && (
                <Button size="xs" variant="outline" onClick={() => void handleReloadLatest()}>
                  Reload latest
                </Button>
              )}
              {actionNotice.pendingSwitchId !== undefined && (
                <>
                  <Button
                    size="xs"
                    disabled={busy}
                    onClick={() => void handleSaveEdit(actionNotice.pendingSwitchId)}
                  >
                    Save and switch
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => handleDiscardAndSwitch(actionNotice.pendingSwitchId!)}
                  >
                    Discard and switch
                  </Button>
                </>
              )}
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Dismiss notice"
                onClick={() => setActionNotice(null)}
              >
                <X aria-hidden="true" />
              </Button>
            </span>
          </div>
        )}

        {!selectedEntry ? (
          <div className="app-console-empty" role="status">
            <p>
              {snapshot.entries.length === 0
                ? "No files in this app yet. Create a file or folder to get started."
                : "Select a file or folder to inspect, edit, or view its revision history."}
            </p>
          </div>
        ) : (
          <>
            <header className="app-console-vfs-header">
              <div className="app-console-vfs-title">
                <span className="app-console-vfs-path fm-mono">{selectedEntry.path}</span>
                {!selectedEntry.folder && (
                  <span className="app-console-vfs-meta fm-mono">
                    v{selectedEntry.version} · {formatByteSize(selectedEntry.size)}
                  </span>
                )}
              </div>
              <div className="app-console-vfs-toolbar">
                {!showingStaging &&
                  !selectedEntry.folder &&
                  !editing &&
                  preview.status === "loaded" &&
                  preview.editable && (
                    <Button size="xs" variant="ghost" disabled={busy} onClick={startEditing}>
                      <Pencil aria-hidden="true" /> Edit
                    </Button>
                  )}
                {!showingStaging && editing && (
                  <>
                    <Button size="xs" disabled={busy} onClick={() => void handleSaveEdit()}>
                      <Save aria-hidden="true" /> Save
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setEditing(false);
                        setDraftText("");
                        setInitialDraftText("");
                        setActionNotice(null);
                      }}
                    >
                      Cancel
                    </Button>
                  </>
                )}
                {!showingStaging && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setRenaming(true);
                      setRenameValue(selectedEntry.name);
                    }}
                  >
                    Rename
                  </Button>
                )}
                {!showingStaging && !selectedEntry.folder && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleExportSelected()}
                  >
                    <Download aria-hidden="true" /> Export
                  </Button>
                )}
                {!showingStaging && (
                  <Button
                    size="xs"
                    variant={historyOpen ? "default" : "ghost"}
                    aria-pressed={historyOpen}
                    onClick={() => {
                      const next = !historyOpen;
                      setHistoryOpen(next);
                      if (next) void loadHistory(selectedEntry.id);
                    }}
                  >
                    <History aria-hidden="true" /> History
                  </Button>
                )}
                {!showingStaging && (
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={busy}
                    aria-label={`Delete ${selectedEntry.path}`}
                    onClick={() => void handleDeleteSelected()}
                  >
                    <Trash2 aria-hidden="true" /> Delete
                  </Button>
                )}
              </div>
            </header>

            {renaming && (
              <form
                className="app-console-vfs-inline-form app-console-vfs-rename-form"
                onSubmit={(e) => void handleRenameSubmit(e)}
              >
                <Input
                  aria-label="Rename entry"
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                />
                <Button size="xs" type="submit" disabled={busy || !renameValue.trim()}>
                  Save name
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  type="button"
                  onClick={() => setRenaming(false)}
                >
                  Cancel
                </Button>
              </form>
            )}

            <div className="app-console-vfs-body">
              <div className="app-console-vfs-preview">
                {selectedEntry.folder ? (
                  <div className="app-console-empty" role="status">
                    <p>Folder {selectedEntry.path}</p>
                    <div className="app-console-folder-quick-actions">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          setCreateMode("file");
                          setCreateName("");
                        }}
                      >
                        New file here
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          setCreateMode("folder");
                          setCreateName("");
                        }}
                      >
                        New folder here
                      </Button>
                    </div>
                  </div>
                ) : editing ? (
                  <Textarea
                    className="app-console-vfs-editor fm-mono"
                    aria-label="Edit file contents"
                    value={draftText}
                    onChange={(event) => setDraftText(event.target.value)}
                    onKeyDown={(event) => {
                      if (
                        hasPrimaryModifier(event.nativeEvent) &&
                        event.key.toLowerCase() === "s"
                      ) {
                        event.preventDefault();
                        void handleSaveEdit();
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
                    <Button size="xs" disabled={busy} onClick={() => void handleExportSelected()}>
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
                          Binary file ({formatByteSize(preview.entry.size)}) cannot be previewed.
                          Save a copy to your computer to open it.
                        </p>
                        <Button
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleExportSelected()}
                        >
                          <Download aria-hidden="true" /> Export
                        </Button>
                      </div>
                    }
                  />
                ) : null}
              </div>

              {historyOpen && (
                <aside className="app-console-vfs-history" aria-label="File revision history">
                  <header className="app-console-section-head">
                    <span className="app-console-section-title">Revision history</span>
                  </header>
                  {historyLoading ? (
                    <p className="app-console-empty" role="status">
                      Loading history…
                    </p>
                  ) : historyItems.length === 0 ? (
                    <p className="app-console-empty">No revisions recorded.</p>
                  ) : (
                    <ol className="app-console-history-list">
                      {historyItems.map((rev) => (
                        <li key={rev.id} className="app-console-history-row">
                          <div className="app-console-history-top">
                            <span className="app-console-history-action">{rev.action}</span>
                            <span className="app-console-history-author">
                              {formatActorLabel(rev.author)}
                            </span>
                            <span className="app-console-time fm-mono">
                              {formatTimestamp(rev.createdAt)}
                            </span>
                          </div>
                          <div className="app-console-history-path fm-mono">
                            {rev.fromPath ? `${rev.fromPath} → ${rev.path}` : rev.path}
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </aside>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
