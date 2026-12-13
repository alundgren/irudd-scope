import {
  Check,
  Copy,
  FlaskConical,
  GitBranch,
  OctagonAlert,
  Play,
  RotateCcw,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import type {
  AppCheckpointSummary,
  AppMigrationStatus,
  MigrationApplyResult,
  MigrationDryRunResult,
  VfsDiff,
} from "../../capabilities/migrations/contract.ts";
import { Button } from "../../renderer/components/ui/button.tsx";

export function formatDiffSummary(diff: VfsDiff): string {
  const parts: string[] = [];
  if (diff.added.length > 0) parts.push(`+${diff.added.length} added`);
  if (diff.modified.length > 0) parts.push(`~${diff.modified.length} modified`);
  if (diff.deleted.length > 0) parts.push(`-${diff.deleted.length} deleted`);
  if (parts.length === 0) return "No file changes";
  return parts.join(", ");
}

export function DiffPathList({ diff, maxItems = 12 }: { diff: VfsDiff; maxItems?: number }) {
  const rows: { kind: "added" | "modified" | "deleted"; symbol: string; path: string }[] = [
    ...diff.added.map((e) => ({ kind: "added" as const, symbol: "+", path: e.path })),
    ...diff.modified.map((e) => ({ kind: "modified" as const, symbol: "~", path: e.path })),
    ...diff.deleted.map((e) => ({ kind: "deleted" as const, symbol: "-", path: e.path })),
  ];
  if (rows.length === 0) {
    return <p className="app-migration-diff-empty">No files added, modified, or deleted.</p>;
  }
  const shown = rows.slice(0, maxItems);
  const more = rows.length - shown.length;
  return (
    <ul className="app-migration-diff-list fm-mono">
      {shown.map((row) => (
        <li
          key={`${row.kind}:${row.path}`}
          className={`app-migration-diff-item app-migration-diff-item--${row.kind}`}
        >
          <span className="app-migration-diff-symbol" aria-hidden="true">
            {row.symbol}
          </span>
          <span className="app-migration-diff-path">{row.path}</span>
        </li>
      ))}
      {more > 0 && <li className="app-migration-diff-more">…and {more} more</li>}
    </ul>
  );
}

export function AppMigrationBanners({
  status,
  busy,
  canUndo,
  canRedo,
  dryRunResult,
  lastFailure,
  onDryRun,
  onApplyMigration,
  onStartStaging,
  onApplyStaging,
  onDiscardStaging,
  onInspectFiles,
  onRequestRestore,
  onUndo,
  onRedo,
  onAskAgent,
}: {
  status: AppMigrationStatus;
  busy: boolean;
  canUndo: boolean;
  canRedo: boolean;
  dryRunResult: Extract<MigrationDryRunResult, { ok: true }> | null;
  lastFailure: Extract<MigrationDryRunResult | MigrationApplyResult, { ok: false }> | null;
  onDryRun: () => void;
  onApplyMigration: () => void;
  onStartStaging: () => void;
  onApplyStaging: () => void;
  onDiscardStaging: () => void;
  onInspectFiles: () => void;
  onRequestRestore: (checkpoint: AppCheckpointSummary) => void;
  onUndo: () => void;
  onRedo: () => void;
  onAskAgent: (prompt: string) => void;
}) {
  const matchingCheckpoint =
    status.matchingCheckpointId !== null
      ? (status.checkpoints.find((cp) => cp.id === status.matchingCheckpointId) ?? null)
      : null;

  return (
    <div className="app-migration-banners">
      {status.state === "unsupported-api" && (
        <div
          className="app-migration-banner app-migration-banner--warning"
          role="alert"
          data-testid="app-migration-banner"
          data-migration-state="unsupported-api"
        >
          <div className="app-migration-banner-main">
            <TriangleAlert className="app-migration-banner-icon" aria-hidden="true" />
            <div className="app-migration-banner-copy">
              <strong>
                {status.apiStatus === "too-old"
                  ? `Unsupported Scope API v${status.codeApi}`
                  : `Newer Scope API v${status.codeApi} required`}
              </strong>
              <p>
                {status.apiStatus === "too-old"
                  ? `This app targets Scope API v${status.codeApi}, which is older than supported v${status.minSupportedApi}. Opened in a read-only safe state.`
                  : `This app targets Scope API v${status.codeApi}, which is newer than this Scope build supports (v${status.currentApi}). Opened in a read-only safe state.`}
              </p>
            </div>
          </div>
          <div className="app-migration-banner-actions">
            <Button
              size="xs"
              variant="primary"
              onClick={() =>
                onAskAgent(
                  `Upgrade this app from Scope API v${status.codeApi} to api: ${status.currentApi} so it runs cleanly on the current @scope/app SDK without losing VFS data.`,
                )
              }
            >
              <Sparkles aria-hidden="true" /> Ask agent to upgrade this app
            </Button>
          </div>
        </div>
      )}

      {status.state === "migration-needed" && (
        <div
          className={`app-migration-banner ${
            lastFailure ? "app-migration-banner--failure" : "app-migration-banner--info"
          }`}
          role="alert"
          data-testid="app-migration-banner"
          data-migration-state="migration-needed"
        >
          <div className="app-migration-banner-main">
            {lastFailure ? (
              <OctagonAlert className="app-migration-banner-icon" aria-hidden="true" />
            ) : (
              <GitBranch className="app-migration-banner-icon" aria-hidden="true" />
            )}
            <div className="app-migration-banner-copy">
              <strong>
                Data migration needed (v{status.hostDataVersion} → v{status.codeDataVersion})
              </strong>
              <p>
                {status.missingSteps.length > 0
                  ? `Missing migration record(s) for version(s): ${status.missingSteps.join(", ")}. Live data stays untouched at v${status.hostDataVersion}.`
                  : `App code expects data v${status.codeDataVersion}, while live VFS data is at v${status.hostDataVersion}. Steps ${status.pendingSteps.map((s) => `v${s}`).join(" → ")} will run on a copy and smoke-boot before swapping.`}
              </p>
              {lastFailure && (
                <div className="app-migration-error-box" data-testid="app-migration-error">
                  <strong>
                    {lastFailure.phase === "smoke-boot"
                      ? "Smoke-boot failed"
                      : lastFailure.failedStep !== null
                        ? `Migration failed at step v${lastFailure.failedStep}`
                        : "Migration failed"}
                  </strong>
                  <span>{lastFailure.error}</span>
                  <span>Live VFS data was left untouched at v{status.hostDataVersion}.</span>
                </div>
              )}
              {dryRunResult && (
                <div className="app-migration-dry-run-box" data-testid="app-migration-dry-run">
                  <div className="app-migration-dry-run-head">
                    <Check size={14} aria-hidden="true" />
                    <span>
                      Dry run passed (v{dryRunResult.fromVersion} → v{dryRunResult.toVersion},
                      smoke-boot OK): {formatDiffSummary(dryRunResult.diff)}
                    </span>
                  </div>
                  <DiffPathList diff={dryRunResult.diff} maxItems={8} />
                </div>
              )}
            </div>
          </div>
          <div className="app-migration-banner-actions">
            {status.missingSteps.length === 0 && (
              <>
                <Button size="xs" variant="outline" disabled={busy} onClick={onDryRun}>
                  <FlaskConical aria-hidden="true" /> Dry run
                </Button>
                <Button
                  size="xs"
                  variant={status.staging?.active ? "secondary" : "primary"}
                  disabled={busy}
                  onClick={onApplyMigration}
                >
                  <Play aria-hidden="true" /> Migrate &amp; apply
                </Button>
              </>
            )}
            {!status.staging?.active && (
              <Button size="xs" variant="secondary" disabled={busy} onClick={onStartStaging}>
                <Copy aria-hidden="true" /> Migrate with agent on a copy
              </Button>
            )}
            {dryRunResult && (
              <Button size="xs" variant="ghost" onClick={onInspectFiles}>
                Inspect in Files
              </Button>
            )}
            {canUndo && (
              <Button size="xs" variant="ghost" disabled={busy} onClick={onUndo}>
                <RotateCcw aria-hidden="true" /> Stay on previous version
              </Button>
            )}
            {!canUndo && matchingCheckpoint && (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => onRequestRestore(matchingCheckpoint)}
              >
                <RotateCcw aria-hidden="true" /> Stay on previous version
              </Button>
            )}
            {(lastFailure || status.missingSteps.length > 0) && (
              <Button
                size="xs"
                variant="secondary"
                onClick={() =>
                  onAskAgent(
                    lastFailure
                      ? `Fix the data migration from v${status.hostDataVersion} to v${status.codeDataVersion}. Failure (${lastFailure.phase}${lastFailure.failedStep !== null ? ` step v${lastFailure.failedStep}` : ""}): ${lastFailure.error}`
                      : `Add the missing migration record(s) for version(s) ${status.missingSteps.join(", ")} to migrate data from v${status.hostDataVersion} to v${status.codeDataVersion}.`,
                  )
                }
              >
                <Sparkles aria-hidden="true" /> Ask agent to fix
              </Button>
            )}
          </div>
        </div>
      )}

      {status.state === "code-behind-data" && (
        <div
          className="app-migration-banner app-migration-banner--warning"
          role="alert"
          data-testid="app-migration-banner"
          data-migration-state="code-behind-data"
        >
          <div className="app-migration-banner-main">
            <TriangleAlert className="app-migration-banner-icon" aria-hidden="true" />
            <div className="app-migration-banner-copy">
              <strong>
                Code expects data v{status.codeDataVersion}, live data is v{status.hostDataVersion}
              </strong>
              <p>
                Opened in a read-only safe state so older code cannot corrupt newer VFS files.
                Restore a matching checkpoint or ask the agent to reconcile the code with live data
                v{status.hostDataVersion}.
              </p>
            </div>
          </div>
          <div className="app-migration-banner-actions">
            {matchingCheckpoint && (
              <Button
                size="xs"
                variant="primary"
                disabled={busy}
                onClick={() => onRequestRestore(matchingCheckpoint)}
              >
                <RotateCcw aria-hidden="true" /> Restore matching checkpoint (v
                {matchingCheckpoint.dataVersion})
              </Button>
            )}
            {canRedo && (
              <Button size="xs" variant="outline" disabled={busy} onClick={onRedo}>
                Redo code change
              </Button>
            )}
            <Button
              size="xs"
              variant="secondary"
              onClick={() =>
                onAskAgent(
                  `This app's code expects data v${status.codeDataVersion}, but live VFS data is at v${status.hostDataVersion}. Update the app code to work with data v${status.hostDataVersion} (or reconcile the schema cleanly).`,
                )
              }
            >
              <Sparkles aria-hidden="true" /> Ask agent to fix
            </Button>
          </div>
        </div>
      )}

      {status.staging?.active && (
        <div
          className="app-migration-banner app-migration-banner--staging"
          role="status"
          data-testid="app-staging-banner"
        >
          <div className="app-migration-banner-main">
            <Copy className="app-migration-banner-icon" aria-hidden="true" />
            <div className="app-migration-banner-copy">
              <strong>
                Staging migration copy active · {formatDiffSummary(status.staging.diff)}
              </strong>
              <p>
                Edit-mode agent file tools (<code>vfs_*</code>) write to this copy while live files
                remain untouched. Review the diff in Debug Console Files before applying.
              </p>
            </div>
          </div>
          <div className="app-migration-banner-actions">
            <Button size="xs" variant="outline" onClick={onInspectFiles}>
              Inspect diff in Files
            </Button>
            <Button size="xs" variant="primary" disabled={busy} onClick={onApplyStaging}>
              Apply migration copy
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={onDiscardStaging}>
              Discard copy
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
