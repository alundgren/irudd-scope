import { Copy, RotateCcw, Trash2 } from "lucide-react";
import type {
  AppCheckpointSummary,
  AppMigrationStatus,
  MigrationDryRunResult,
} from "../../capabilities/migrations/contract.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import { formatTimestamp } from "./debug-console-model.ts";
import { DiffPathList, formatDiffSummary } from "./migration-banner.tsx";

export function ConsoleCheckpointsPanel({
  migrationStatus,
  busy,
  stagingActive,
  onStartStaging,
  onRequestRestoreCheckpoint,
  onRequestDeleteCheckpoint,
}: {
  migrationStatus: AppMigrationStatus | null;
  busy: boolean;
  stagingActive: boolean;
  onStartStaging?: () => void;
  onRequestRestoreCheckpoint?: (checkpoint: AppCheckpointSummary) => void;
  onRequestDeleteCheckpoint?: (checkpoint: AppCheckpointSummary) => void;
}) {
  return (
    <section className="app-console-vfs-checkpoints" aria-label="Migration checkpoints">
      <header className="app-console-section-head">
        <span className="app-console-section-title">
          Checkpoints ({migrationStatus?.checkpoints.length ?? 0})
        </span>
        {!stagingActive && onStartStaging && (
          <Button size="xs" variant="ghost" disabled={busy} onClick={onStartStaging}>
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
                  data v{cp.dataVersion} · {cp.fileCount} {cp.fileCount === 1 ? "file" : "files"} ·{" "}
                  {formatTimestamp(cp.createdAt)}
                </span>
              </div>
              {(onRequestRestoreCheckpoint || onRequestDeleteCheckpoint) && (
                <div className="app-console-checkpoint-actions">
                  {onRequestRestoreCheckpoint && (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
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
                      disabled={busy}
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
  );
}

export function ConsoleMigrationDiffPanel({
  migrationStatus,
  dryRunResult,
  busy,
  onApplyStaging,
  onDiscardStaging,
}: {
  migrationStatus: AppMigrationStatus | null;
  dryRunResult: Extract<MigrationDryRunResult, { ok: true }> | null;
  busy: boolean;
  onApplyStaging?: () => void;
  onDiscardStaging?: () => void;
}) {
  const staging = migrationStatus?.staging ?? null;
  if (staging?.active) {
    return (
      <div className="app-console-staging-panel" data-testid="console-staging-diff">
        <div className="app-console-staging-head">
          <span className="app-console-staging-badge">Staging migration copy</span>
          <span className="app-console-staging-summary fm-mono">
            {formatDiffSummary(staging.diff)}
          </span>
          <div className="app-console-staging-actions">
            {onApplyStaging && (
              <Button size="xs" variant="secondary" disabled={busy} onClick={onApplyStaging}>
                Apply migration copy
              </Button>
            )}
            {onDiscardStaging && (
              <Button size="xs" variant="outline" disabled={busy} onClick={onDiscardStaging}>
                Discard copy
              </Button>
            )}
          </div>
        </div>
        <DiffPathList diff={staging.diff} maxItems={10} />
      </div>
    );
  }
  if (dryRunResult) {
    return (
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
    );
  }
  return null;
}
