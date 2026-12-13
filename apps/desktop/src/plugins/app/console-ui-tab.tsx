import { useCallback, useEffect, useMemo, useState } from "react";
import { OctagonAlert, RotateCw, ShieldAlert, Trash2 } from "lucide-react";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import {
  formatActorLabel,
  formatComponentState,
  formatTimestamp,
  type AppRuntimeError,
  type AppUiDriveEvent,
  type AppUiSnapshotItem,
} from "./debug-console-model.ts";

export function ConsoleUiTab({
  currentScreen,
  errors,
  driveEvents,
  onClearErrors,
  onRequestSnapshot,
}: {
  currentScreen: string | undefined;
  errors: readonly AppRuntimeError[];
  driveEvents: readonly AppUiDriveEvent[];
  onClearErrors: () => void;
  onRequestSnapshot: () => Promise<AppUiSnapshotItem[]>;
}) {
  const [snapshot, setSnapshot] = useState<AppUiSnapshotItem[] | null>(null);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState("");
  const [filterText, setFilterText] = useState("");

  const refreshSnapshot = useCallback(async () => {
    setSnapshotLoading(true);
    setSnapshotError("");
    try {
      const items = await onRequestSnapshot();
      setSnapshot(items);
    } catch (failure) {
      setSnapshotError(
        failure instanceof Error ? failure.message : "Could not read UI snapshot from frame.",
      );
    } finally {
      setSnapshotLoading(false);
    }
  }, [onRequestSnapshot]);

  useEffect(() => {
    void refreshSnapshot();
  }, [refreshSnapshot, currentScreen]);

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

        {snapshot === null && snapshotLoading ? (
          <p className="app-console-section-empty" role="status">
            Inspecting live UI components…
          </p>
        ) : filteredComponents.length === 0 ? (
          <p className="app-console-section-empty" role="status">
            {snapshot && snapshot.length > 0
              ? "No components match that filter."
              : "No ui-sdk components reported on the active screen."}
          </p>
        ) : (
          <div className="app-console-snapshot-list" role="list" aria-label="ui-sdk components">
            {filteredComponents.map((item) => {
              const stateSummary = formatComponentState(item);
              const label = item.label ?? item.row ?? "";
              return (
                <div
                  key={item.ref}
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

      <section className="app-console-ui-section" aria-label="UI action trace">
        <header className="app-console-section-head">
          <span className="app-console-section-title">UI action trace ({driveEvents.length})</span>
        </header>
        {driveEvents.length === 0 ? (
          <p className="app-console-section-empty">
            No live UI drive actions yet. Agent UI actions and WebMCP steps will appear here.
          </p>
        ) : (
          <ol className="app-console-drive-list" role="log" aria-label="Live UI drive trace">
            {driveEvents.map((event) => (
              <li
                key={event.id}
                className={`app-console-drive-item app-console-drive-item--${event.status}`}
              >
                <span className="app-console-time fm-mono">{formatTimestamp(event.timestamp)}</span>
                <span className="app-console-actor">{formatActorLabel(event.actor)}</span>
                <span className="app-console-method fm-mono">
                  {event.tool ? `${event.tool}: ` : ""}
                  {event.action}
                  {event.ref ? ` (${event.ref})` : ""}
                </span>
                {event.detail && (
                  <span className="app-console-summary fm-mono">{event.detail}</span>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
