import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { OctagonAlert, TriangleAlert, X } from "lucide-react";
import type {
  AppCheckpointSummary,
  AppMigrationStatus,
  MigrationDryRunResult,
} from "../../capabilities/migrations/contract.ts";
import { joinPath, parentPath } from "../../capabilities/vfs/paths.ts";
import type { VfsDeletedEntry, VfsEntry, VfsSnapshot } from "../../capabilities/vfs/types.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import {
  ConsoleCheckpointsPanel,
  ConsoleMigrationDiffPanel,
} from "./console-checkpoints-panel.tsx";
import { ConsoleFileEditor, type FilePreviewState } from "./console-file-editor.tsx";
import { ConsoleFileHistory } from "./console-file-history.tsx";
import { ConsoleFileTree, type ConsoleCreateMode } from "./console-file-tree.tsx";
import {
  applyVfsChangeEvent,
  buildVisibleVfsRows,
  vfsPreviewKind,
  vfsPreviewReadLimit,
} from "./debug-console-model.ts";
import { appIpc } from "./ipc-client.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const LIVE_PREVIEW_RELOAD_DEBOUNCE_MS = 150;

type ActionNotice = {
  readonly kind: "failure" | "warning" | "info";
  readonly text: string;
  readonly canReload?: boolean;
  readonly pendingSwitchId?: number;
};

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
  const staging = migrationStatus?.staging ?? null;
  // Stores the active staging copy's `startedAt` only when the person explicitly switches to Live.
  const [liveOverrideForStagingAt, setLiveOverrideForStagingAt] = useState<number | null>(null);
  const showingStaging = Boolean(staging?.active && liveOverrideForStagingAt !== staging.startedAt);

  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [preview, setPreview] = useState<FilePreviewState>({ status: "idle" });

  // Inline create state
  const [createMode, setCreateMode] = useState<ConsoleCreateMode>(null);
  const [createName, setCreateName] = useState("");
  const [busy, setBusy] = useState(false);

  // Inline text edit state
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [initialDraftText, setInitialDraftText] = useState("");
  const [editVersion, setEditVersion] = useState(0);
  const dirty = editing && draftText !== initialDraftText;

  // Inline rename state
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");

  // Per-file revision history state
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRefreshVersion, setHistoryRefreshVersion] = useState(0);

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
  const loadGenRef = useRef(0);
  const liveReloadTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingLiveReloadRef = useRef<VfsEntry | null>(null);

  const cancelLiveReload = useCallback(() => {
    if (liveReloadTimerRef.current !== undefined) {
      clearTimeout(liveReloadTimerRef.current);
      liveReloadTimerRef.current = undefined;
    }
    pendingLiveReloadRef.current = null;
  }, []);

  const resetEditState = useCallback(() => {
    setEditing(false);
    setDraftText("");
    setInitialDraftText("");
    setRenaming(false);
    setActionNotice(null);
  }, []);

  const loadSnapshot = useCallback(async () => {
    setTreeError("");
    const result = await appIpc.vfsSnapshot(tabId);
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
    const result = await appIpc.vfsRecentDeletes(tabId);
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
        ? await appIpc.migrationStagingRead({ tabId, ref: { id: entry.id }, limit })
        : await appIpc.vfsRead({ tabId, ref: { id: entry.id }, limit });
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
        if (historyOpenRef.current) setHistoryRefreshVersion((v) => v + 1);
      }, LIVE_PREVIEW_RELOAD_DEBOUNCE_MS);
    },
    [tabId, loadFilePreview],
  );

  useEffect(() => {
    let active = true;
    activeTabIdRef.current = tabId;
    cancelLiveReload();
    loadGenRef.current += 1;
    const emptySnapshot: VfsSnapshot = { seq: 0, entries: [] };
    snapshotRef.current = emptySnapshot;
    setSnapshot(emptySnapshot);
    setLoading(true);
    setTreeError("");
    setSelectedId(null);
    setHistoryOpen(false);
    resetEditState();

    const stopEvents = appIpc.subscribeEvents((payload) => {
      if (!active) return;
      if (payload.type === "vfs-deleted-changed") {
        if (payload.tabId === tabId) void loadDeletes();
        return;
      }
      if (payload.type !== "vfs-changed" || payload.tabId !== tabId) return;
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
          resetEditState();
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
            if (historyOpenRef.current) setHistoryRefreshVersion((v) => v + 1);
          } else {
            scheduleLiveReload(change.entry);
          }
        }
      }
    });

    void Promise.all([loadSnapshot(), loadDeletes()]);

    return () => {
      active = false;
      cancelLiveReload();
      loadGenRef.current += 1;
      stopEvents();
    };
  }, [tabId, cancelLiveReload, resetEditState, loadSnapshot, loadDeletes, scheduleLiveReload]);

  useEffect(() => {
    cancelLiveReload();
    if (!selectedEntry || selectedEntry.folder) {
      loadGenRef.current += 1;
      setPreview({ status: "idle" });
      return;
    }
    void loadFilePreview(selectedEntry);
  }, [selectedEntry?.id, selectedEntry?.folder, showingStaging, cancelLiveReload, loadFilePreview]);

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

  async function handleCreateSubmit(event: FormEvent) {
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
      const result = await appIpc.vfsApply({ tabId, ops: [op] });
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
          setRenaming(false);
          setActionNotice(null);
          setSelectedId(created.id);
          if (!created.folder) {
            setEditing(true);
            setDraftText("");
            setInitialDraftText("");
            setEditVersion(created.version);
          } else {
            setEditing(false);
            setDraftText("");
            setInitialDraftText("");
          }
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
    resetEditState();
    setSelectedId(nextId);
  }

  function handleDiscardAndSwitch(nextId: number) {
    resetEditState();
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
      const result = await appIpc.vfsApply({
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
        setRenaming(false);
        setDraftText("");
        setInitialDraftText("");
        setSelectedId(switchToId);
      } else if (updated) {
        await loadFilePreview(updated);
        if (historyOpen) setHistoryRefreshVersion((v) => v + 1);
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
    resetEditState();
    await loadFilePreview(selectedEntry);
    if (historyOpen) setHistoryRefreshVersion((v) => v + 1);
  }

  async function handleRenameSubmit(event: FormEvent) {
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
      const result = await appIpc.vfsApply({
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
      if (historyOpen) setHistoryRefreshVersion((v) => v + 1);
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
      const result = await appIpc.vfsApply({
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
      resetEditState();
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
      const result = await appIpc.vfsExport({ tabId, ref: { id: selectedEntry.id } });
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
      const result = await appIpc.vfsApply({
        tabId,
        ops: [{ op: "restore", id: item.id }],
      });
      if (!result.ok) {
        setActionNotice({ kind: "failure", text: result.error });
        return;
      }
      await Promise.all([loadSnapshot(), loadDeletes()]);
      const restored = result.result.results[0];
      if (restored && !dirty) {
        resetEditState();
        setSelectedId(restored.id);
      }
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
      <ConsoleFileTree
        visibleRows={visibleRows}
        loading={loading}
        treeError={treeError}
        selectedId={selectedId}
        collapsed={collapsed}
        stats={stats}
        busy={busy}
        stagingActive={Boolean(staging?.active)}
        showingStaging={showingStaging}
        createMode={createMode}
        createName={createName}
        baseDirForCreate={baseDirForCreate}
        recentDeletes={recentDeletes}
        checkpointsSlot={
          <ConsoleCheckpointsPanel
            migrationStatus={migrationStatus}
            busy={busy || migrationBusy}
            stagingActive={Boolean(staging?.active)}
            onStartStaging={onStartStaging}
            onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
            onRequestDeleteCheckpoint={onRequestDeleteCheckpoint}
          />
        }
        onStartCreate={(mode) => {
          setCreateMode(mode);
          setCreateName("");
          setActionNotice(null);
        }}
        onCreateNameChange={setCreateName}
        onCancelCreate={() => {
          setCreateMode(null);
          setCreateName("");
        }}
        onCreateSubmit={(event) => void handleCreateSubmit(event)}
        onToggleStaging={() => {
          resetEditState();
          setSelectedId(null);
          if (staging) {
            setLiveOverrideForStagingAt((prev) =>
              prev === staging.startedAt ? null : staging.startedAt,
            );
          }
        }}
        onToggleFolder={toggleFolder}
        onSelectEntry={handleSelectEntry}
        onRestoreDeleted={(item) => void handleRestoreDeleted(item)}
      />

      <div className="app-console-vfs-detail">
        <ConsoleMigrationDiffPanel
          migrationStatus={migrationStatus}
          dryRunResult={dryRunResult}
          busy={busy || migrationBusy}
          onApplyStaging={onApplyStaging}
          onDiscardStaging={onDiscardStaging}
        />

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
          <ConsoleFileEditor
            entry={selectedEntry}
            preview={preview}
            showingStaging={showingStaging}
            busy={busy}
            editing={editing}
            draftText={draftText}
            renaming={renaming}
            renameValue={renameValue}
            historyOpen={historyOpen}
            historySlot={
              historyOpen && !showingStaging ? (
                <ConsoleFileHistory
                  tabId={tabId}
                  entryId={selectedEntry.id}
                  refreshVersion={historyRefreshVersion}
                />
              ) : null
            }
            onStartEditing={startEditing}
            onDraftChange={setDraftText}
            onSaveEdit={() => void handleSaveEdit()}
            onCancelEdit={() => {
              setEditing(false);
              setDraftText("");
              setInitialDraftText("");
              setActionNotice(null);
            }}
            onStartRename={() => {
              setRenaming(true);
              setRenameValue(selectedEntry.name);
            }}
            onRenameValueChange={setRenameValue}
            onRenameSubmit={(event) => void handleRenameSubmit(event)}
            onCancelRename={() => setRenaming(false)}
            onExport={() => void handleExportSelected()}
            onToggleHistory={() => setHistoryOpen((prev) => !prev)}
            onDelete={() => void handleDeleteSelected()}
            onQuickCreate={(mode) => {
              setCreateMode(mode);
              setCreateName("");
            }}
          />
        )}
      </div>
    </div>
  );
}
