import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OctagonAlert, Play, RotateCw, ShieldAlert, Trash2 } from "lucide-react";
import type { AppLiveDriveTraceEntry } from "../../capabilities/contract.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import {
  formatActorLabel,
  formatComponentState,
  formatTimestamp,
  parseUiSnapshotItems,
  type AppRuntimeError,
  type AppUiSnapshotItem,
} from "./debug-console-model.ts";

function driveStatusLabel(status: AppLiveDriveTraceEntry["status"]): string {
  if (status === "running") return "Running";
  if (status === "denied") return "Denied";
  if (status === "stopped") return "Stopped";
  if (status === "error") return "Error";
  return "OK";
}

export function ConsoleUiTab({
  currentScreen,
  frameKey,
  frameReadyVersion,
  driveCompleteVersion,
  errors,
  driveTrace = [],
  onClearErrors,
  onClearDriveTrace,
  onRequestSnapshot,
}: {
  currentScreen: string | undefined;
  frameKey?: string;
  frameReadyVersion?: number;
  driveCompleteVersion?: number;
  errors: readonly AppRuntimeError[];
  driveTrace?: readonly AppLiveDriveTraceEntry[];
  onClearErrors: () => void;
  onClearDriveTrace?: () => void;
  onRequestSnapshot: () => Promise<AppUiSnapshotItem[]>;
}) {
  const [snapshot, setSnapshot] = useState<AppUiSnapshotItem[] | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState("");
  const [filterText, setFilterText] = useState("");

  const snapshotReqIdRef = useRef(0);
  const prevFrameKeyRef = useRef(frameKey);
  const lastRefreshedFrameKeyRef = useRef<string | undefined>(undefined);
  const lastReadyVersionRef = useRef<number | undefined>(undefined);

  const refreshSnapshot = useCallback(async () => {
    const reqId = ++snapshotReqIdRef.current;
    setSnapshotLoading(true);
    setSnapshotError("");
    try {
      const items = await onRequestSnapshot();
      if (reqId !== snapshotReqIdRef.current) return;
      setSnapshot(parseUiSnapshotItems(items));
    } catch (failure) {
      if (reqId !== snapshotReqIdRef.current) return;
      setSnapshotError(
        failure instanceof Error ? failure.message : "Could not read UI snapshot from frame.",
      );
    } finally {
      if (reqId === snapshotReqIdRef.current) {
        setSnapshotLoading(false);
      }
    }
  }, [onRequestSnapshot]);

  useEffect(
    () => () => {
      snapshotReqIdRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (prevFrameKeyRef.current === frameKey) return;
    prevFrameKeyRef.current = frameKey;
    snapshotReqIdRef.current += 1;
    setSnapshot(null);
    setSnapshotError("");
    setSnapshotLoading(false);
  }, [frameKey]);

  useEffect(() => {
    if (frameReadyVersion === 0) return;
    // When frameReadyVersion is tracked, wait for the reloaded frame's prototype:ready
    // signal before querying snapshot so we don't race the remounting iframe.
    if (
      frameReadyVersion !== undefined &&
      frameKey !== undefined &&
      lastRefreshedFrameKeyRef.current !== frameKey &&
      lastReadyVersionRef.current === frameReadyVersion
    ) {
      return;
    }
    lastRefreshedFrameKeyRef.current = frameKey;
    lastReadyVersionRef.current = frameReadyVersion;
    void refreshSnapshot();
  }, [refreshSnapshot, currentScreen, frameKey, frameReadyVersion, driveCompleteVersion]);

  const filteredComponents = useMemo(() => {
    if (!snapshot) return [];
    const query = filterText.trim().toLowerCase();
    if (!query) return snapshot;
    return snapshot.filter((item) => {
      const haystack = [item.ref, item.component, item.label, item.row, item.section, item.confirm]
        .filter((part): part is string => typeof part === "string")
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [snapshot, filterText]);

  return (
    <div className="app-console-ui" data-testid="console-ui-tab">
      <section className="app-console-ui-section" aria-label="Runtime errors">
        <header className="app-console-section-head">
          <span className="app-console-section-title">Runtime errors ({errors.length})</span>
          {errors.length > 0 && (
            <Button size="xs" variant="ghost" onClick={onClearErrors}>
              <Trash2 aria-hidden="true" /> Clear
            </Button>
          )}
        </header>
        {errors.length === 0 ? (
          <p className="app-console-section-empty">
            No uncaught script errors or unhandled rejections.
          </p>
        ) : (
          <ol className="app-console-error-list" role="log" aria-label="Uncaught errors">
            {errors.map((err) => (
              <li key={err.id} className="app-console-error-item">
                <OctagonAlert className="app-console-status-icon" aria-hidden="true" />
                <span className="app-console-time fm-mono">{formatTimestamp(err.timestamp)}</span>
                <span className="app-console-error-source">{err.source}</span>
                <span className="app-console-error-message fm-mono">{err.message}</span>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section
        className="app-console-ui-section"
        aria-label="Live drive trace"
        data-testid="console-drive-trace"
      >
        <header className="app-console-section-head">
          <span className="app-console-section-title">Live drive trace ({driveTrace.length})</span>
          {driveTrace.length > 0 && onClearDriveTrace && (
            <Button size="xs" variant="ghost" onClick={onClearDriveTrace}>
              <Trash2 aria-hidden="true" /> Clear
            </Button>
          )}
        </header>
        {driveTrace.length === 0 ? (
          <p className="app-console-section-empty">No live UI drive actions recorded yet.</p>
        ) : (
          <ol className="app-console-trace-list" role="log" aria-label="Live drive actions">
            {driveTrace.map((entry) => (
              <li
                key={entry.driveId}
                className={`app-console-trace-item app-console-trace-item--${entry.status}`}
                data-status={entry.status}
                data-cause-id={entry.causeId}
              >
                <Play className="app-console-status-icon" aria-hidden="true" />
                <span className="app-console-time fm-mono">{formatTimestamp(entry.timestamp)}</span>
                <span
                  className={`app-console-trace-status app-console-trace-status--${entry.status}`}
                >
                  {driveStatusLabel(entry.status)}
                </span>
                <span className="app-console-actor">{formatActorLabel(entry.actor)}</span>
                <span className="app-console-method fm-mono">{entry.tool}</span>
                <span className="app-console-trace-window fm-mono">{entry.windowId}</span>
                <span className="app-console-summary fm-mono">{entry.detail ?? entry.summary}</span>
                <span
                  className="app-console-cause-pill fm-mono"
                  title={`Cause ID: ${entry.causeId}`}
                >
                  {entry.causeId}
                </span>
                {entry.durationMs !== undefined && (
                  <span className="app-console-duration fm-mono">{entry.durationMs} ms</span>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="app-console-ui-section" aria-label="UI snapshot inspector">
        <header className="app-console-section-head">
          <div className="app-console-snapshot-meta">
            <span className="app-console-section-title">UI snapshot</span>
            <span className="app-console-screen-pill">
              Active screen: <strong className="fm-mono">{currentScreen ?? "None"}</strong>
            </span>
          </div>
          <div className="app-console-snapshot-controls">
            <Input
              className="app-console-snapshot-filter"
              aria-label="Filter UI components"
              placeholder="Filter components…"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
            />
            <Button
              size="xs"
              variant="outline"
              disabled={snapshotLoading}
              onClick={() => void refreshSnapshot()}
            >
              <RotateCw aria-hidden="true" /> Refresh snapshot
            </Button>
          </div>
        </header>

        {snapshotError && (
          <div className="fm-notice fm-notice--failure app-console-notice" role="alert">
            <OctagonAlert aria-hidden="true" />
            <span>{snapshotError}</span>
          </div>
        )}

        {snapshot === null ? (
          snapshotError ? null : (
            <p className="app-console-section-empty" role="status">
              {snapshotLoading ? "Inspecting live UI components…" : "Waiting for app frame…"}
            </p>
          )
        ) : filteredComponents.length === 0 ? (
          <p className="app-console-section-empty" role="status">
            {snapshot.length > 0
              ? "No components match that filter."
              : "No interactive components reported on the active screen."}
          </p>
        ) : (
          <div className="app-console-snapshot-list" role="list" aria-label="ui-sdk components">
            {filteredComponents.map((item, index) => {
              const stateSummary = formatComponentState(item);
              const label = item.label ?? item.row ?? "";
              return (
                <div
                  key={`${item.ref}:${index}`}
                  role="listitem"
                  className="app-console-snapshot-row"
                  data-component={item.component}
                  data-ref={item.ref}
                >
                  <div className="app-console-snapshot-main">
                    <span className="app-console-snapshot-ref fm-mono">{item.ref}</span>
                    <span className="app-console-snapshot-type fm-mono">{item.component}</span>
                    {label && <span className="app-console-snapshot-label">{label}</span>}
                    {stateSummary && (
                      <span className="app-console-snapshot-value fm-mono">{stateSummary}</span>
                    )}
                    {item.confirm && (
                      <span
                        className="app-console-confirm-marker"
                        title={`Requires person confirmation: ${item.confirm}`}
                      >
                        <ShieldAlert size={13} aria-hidden="true" />
                        Confirm: {item.confirm}
                      </span>
                    )}
                  </div>
                  {item.actions.length > 0 && (
                    <div className="app-console-snapshot-actions fm-mono">
                      Actions: {item.actions.join(", ")}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
