import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AppCheckpointSummary,
  AppMigrationStatus,
  MigrationApplyResult,
  MigrationDryRunResult,
} from "../../capabilities/migrations/contract.ts";
import { checkAppApiCompatibility } from "../../prototype/contract.ts";
import { appIpc, hasAppBridge } from "./ipc-client.ts";

export type AppMigrationCheckError = {
  readonly message: string;
  readonly retryable: boolean;
};

export type AppMigrationDryRunSuccess = Extract<MigrationDryRunResult, { ok: true }>;
export type AppMigrationFailure = Extract<
  MigrationDryRunResult | MigrationApplyResult,
  { ok: false }
>;

export function useAppMigration({
  tabId,
  hasSnapshot,
  contentSignature,
  codeApi,
  codeDataVersion,
  onNotice,
  onReloadRecords,
  onReloadFrame,
  onOpenFilesConsole,
  onAskAgent,
}: {
  tabId: string;
  hasSnapshot: boolean;
  contentSignature: number;
  codeApi: number;
  codeDataVersion: number;
  onNotice: (message: string) => void;
  onReloadRecords: () => Promise<unknown>;
  onReloadFrame: () => void;
  onOpenFilesConsole: () => void;
  onAskAgent: (prompt: string) => void;
}) {
  const [migrationEntry, setMigrationEntry] = useState<{
    readonly status: AppMigrationStatus;
    readonly signature: number;
  } | null>(null);
  const [checkError, setCheckError] = useState<AppMigrationCheckError | null>(null);
  const [dryRunResult, setDryRunResult] = useState<AppMigrationDryRunSuccess | null>(null);
  const [failure, setFailure] = useState<AppMigrationFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<AppCheckpointSummary | null>(null);
  const [pendingDeleteCheckpoint, setPendingDeleteCheckpoint] =
    useState<AppCheckpointSummary | null>(null);

  const contentSignatureRef = useRef(contentSignature);
  contentSignatureRef.current = contentSignature;
  const migrationReqRef = useRef(0);

  const apiUnsupported = useMemo(
    () => checkAppApiCompatibility(codeApi) !== "supported",
    [codeApi],
  );

  const status =
    hasSnapshot &&
    migrationEntry !== null &&
    migrationEntry.signature === contentSignature &&
    migrationEntry.status.codeDataVersion === codeDataVersion &&
    migrationEntry.status.codeApi === codeApi
      ? migrationEntry.status
      : null;

  const safeReadOnly = apiUnsupported || status === null || status.state !== "ready";

  const refreshStatus = useCallback(async () => {
    const reqId = ++migrationReqRef.current;
    const reqSignature = contentSignatureRef.current;
    if (!hasAppBridge()) {
      setMigrationEntry(null);
      setCheckError({
        message:
          "Compatibility check is unavailable right now. Reload or restart Scope to try again.",
        retryable: false,
      });
      return;
    }
    setCheckError(null);
    try {
      const next = await appIpc.migrationStatus(tabId);
      if (reqId !== migrationReqRef.current || reqSignature !== contentSignatureRef.current) {
        return;
      }
      setMigrationEntry({ status: next, signature: reqSignature });
      setCheckError(null);
      if (next.state === "ready") {
        setDryRunResult(null);
        setFailure(null);
      }
    } catch {
      if (reqId !== migrationReqRef.current || reqSignature !== contentSignatureRef.current) {
        return;
      }
      setMigrationEntry(null);
      setCheckError({
        message:
          "Could not check this app's compatibility right now. Try checking again or reload the tab.",
        retryable: true,
      });
    }
  }, [tabId]);

  useEffect(() => {
    if (!hasSnapshot) return;
    setDryRunResult(null);
    setFailure(null);
    void refreshStatus();
  }, [hasSnapshot, refreshStatus, contentSignature]);

  useEffect(() => {
    if (!hasSnapshot) return;
    return appIpc.onEvent("migration-changed", (event) => {
      if (event.tabId === tabId) void refreshStatus();
    });
  }, [hasSnapshot, tabId, refreshStatus]);

  const dryRun = useCallback(async () => {
    setBusy(true);
    setFailure(null);
    try {
      const result = await appIpc.migrationRun({ tabId, dryRun: true });
      if (result.ok) {
        setDryRunResult(result as AppMigrationDryRunSuccess);
      } else {
        setDryRunResult(null);
        setFailure(result);
      }
    } catch (err) {
      setFailure({
        ok: false,
        fromVersion: status?.hostDataVersion ?? 1,
        toVersion: status?.codeDataVersion ?? 1,
        phase: "migrate",
        failedStep: null,
        error: err instanceof Error ? err.message : "Dry run failed.",
        durationMs: 0,
      });
    } finally {
      setBusy(false);
    }
  }, [tabId, status?.hostDataVersion, status?.codeDataVersion]);

  const applyMigration = useCallback(async () => {
    setBusy(true);
    setFailure(null);
    try {
      const result = await appIpc.migrationRun({ tabId, dryRun: false });
      if (result.ok) {
        setDryRunResult(null);
        setFailure(null);
        onNotice(
          `Migrated data from v${result.fromVersion} to v${result.toVersion} and saved a rollback checkpoint.`,
        );
        await refreshStatus();
        onReloadFrame();
      } else {
        setFailure(result);
      }
    } catch (err) {
      setFailure({
        ok: false,
        fromVersion: status?.hostDataVersion ?? 1,
        toVersion: status?.codeDataVersion ?? 1,
        phase: "migrate",
        failedStep: null,
        error: err instanceof Error ? err.message : "Migration failed.",
        durationMs: 0,
      });
    } finally {
      setBusy(false);
    }
  }, [
    tabId,
    status?.hostDataVersion,
    status?.codeDataVersion,
    onNotice,
    refreshStatus,
    onReloadFrame,
  ]);

  const startStaging = useCallback(async () => {
    setBusy(true);
    try {
      const res = await appIpc.migrationStagingStart(tabId);
      if (!res.ok) {
        onNotice(res.error);
        return;
      }
      setMigrationEntry({ status: res.status, signature: contentSignatureRef.current });
      onOpenFilesConsole();
      onAskAgent(
        `A staging copy of this app's VFS is active (live data is untouched). Use the vfs_* tools to migrate the staged files to match data v${res.status.codeDataVersion}, then summarize the changes so I can review and apply the copy.`,
      );
    } finally {
      setBusy(false);
    }
  }, [tabId, onNotice, onOpenFilesConsole, onAskAgent]);

  const applyStaging = useCallback(async () => {
    setBusy(true);
    try {
      const res = await appIpc.migrationStagingApply(tabId);
      if (!res.ok) {
        onNotice(res.error);
        return;
      }
      setMigrationEntry({ status: res.status, signature: contentSignatureRef.current });
      setDryRunResult(null);
      setFailure(null);
      onNotice("Applied staging migration copy and saved a rollback checkpoint.");
      onReloadFrame();
    } finally {
      setBusy(false);
    }
  }, [tabId, onNotice, onReloadFrame]);

  const discardStaging = useCallback(async () => {
    setBusy(true);
    try {
      const res = await appIpc.migrationStagingDiscard(tabId);
      if (!res.ok) {
        onNotice(res.error);
        return;
      }
      setMigrationEntry({ status: res.status, signature: contentSignatureRef.current });
      onNotice("Discarded staging migration copy. Live VFS files were left untouched.");
    } finally {
      setBusy(false);
    }
  }, [tabId, onNotice]);

  const revertToMatchedCode = useCallback(async () => {
    setBusy(true);
    try {
      const res = await appIpc.migrationRevertCode(tabId);
      if (!res.ok) {
        onNotice(res.error);
        return;
      }
      setDryRunResult(null);
      setFailure(null);
      onNotice(
        `Reverted app code to the previous version matching live data v${res.dataVersion}. Live app files were left untouched.`,
      );
      await onReloadRecords();
      await refreshStatus();
      onReloadFrame();
    } finally {
      setBusy(false);
    }
  }, [tabId, onNotice, onReloadRecords, refreshStatus, onReloadFrame]);

  const confirmDeleteCheckpoint = useCallback(async () => {
    if (!pendingDeleteCheckpoint) return;
    const target = pendingDeleteCheckpoint;
    setPendingDeleteCheckpoint(null);
    setBusy(true);
    try {
      const res = await appIpc.migrationDeleteCheckpoint({
        tabId,
        checkpointId: target.id,
      });
      if (!res.ok) {
        onNotice(res.error);
        return;
      }
      setMigrationEntry({ status: res.status, signature: contentSignatureRef.current });
      onNotice(`Deleted checkpoint "${target.label}".`);
    } finally {
      setBusy(false);
    }
  }, [pendingDeleteCheckpoint, tabId, onNotice]);

  const confirmRestoreCheckpoint = useCallback(async () => {
    if (!pendingRestore) return;
    const target = pendingRestore;
    setPendingRestore(null);
    setBusy(true);
    try {
      const res = await appIpc.migrationRestoreCheckpoint({
        tabId,
        checkpointId: target.id,
      });
      if (!res.ok) {
        onNotice(res.error);
        return;
      }
      setDryRunResult(null);
      setFailure(null);
      onNotice(`Restored checkpoint "${res.checkpoint.label}" (data v${res.dataVersion}).`);
      await Promise.all([refreshStatus(), onReloadRecords()]);
      onReloadFrame();
    } finally {
      setBusy(false);
    }
  }, [pendingRestore, tabId, onNotice, refreshStatus, onReloadRecords, onReloadFrame]);

  return {
    status,
    checkError,
    apiUnsupported,
    dryRunResult,
    failure,
    busy,
    safeReadOnly,
    pendingRestore,
    pendingDeleteCheckpoint,
    refreshStatus,
    dryRun,
    applyMigration,
    startStaging,
    applyStaging,
    discardStaging,
    revertToMatchedCode,
    requestRestoreCheckpoint: setPendingRestore,
    cancelRestoreCheckpoint: useCallback(() => setPendingRestore(null), []),
    confirmRestoreCheckpoint,
    requestDeleteCheckpoint: setPendingDeleteCheckpoint,
    cancelDeleteCheckpoint: useCallback(() => setPendingDeleteCheckpoint(null), []),
    confirmDeleteCheckpoint,
  };
}
