import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import { APP_CARD_ID, type CanvasChanged } from "../../canvas-records/contract.ts";
import {
  LIVE_VOLUME_ID,
  STAGING_VOLUME_ID,
  migrateVolumeId,
  smokeVolumeId,
} from "../../library/app-vfs-store.ts";
import type { ArtifactStore } from "../../library/store.ts";
import { assemblePrototypeHtml, prototypeParts } from "../../prototype/assemble.ts";
import { CURRENT_API, MIN_SUPPORTED_API, missingMigrationSteps } from "../../prototype/contract.ts";
import { PROTOTYPE_ASSETS } from "../../prototype/frame.ts";
import type { Workspace } from "../../workspace/contract.ts";
import { sendAppEvent } from "../app-events.ts";
import {
  AppAgentTurnTracker,
  evaluateAppCompatibility,
  requireAppTab,
  resolveAppCard,
} from "../app-state.ts";
import type { AppAgentTurnUpdate } from "../contract.ts";
import { CAPABILITIES } from "../registry.ts";
import type { VfsBackendResolution } from "../vfs/agent-tools.ts";
import { bindVfsBackend, dispatchVfsMethod } from "../vfs/dispatch.ts";
import { parseVfsRef } from "../vfs/helpers.ts";
import { FileError } from "../vfs/paths.ts";
import type { VfsReadResult } from "../vfs/types.ts";
import {
  DEFAULT_MIGRATION_STEP_TIMEOUT_MS,
  type AppMigrationStatus,
  type AppStagingSummary,
  type DeleteCheckpointResult,
  type MigrationApplyResult,
  type MigrationDryRunResult,
  type RestoreCheckpointResult,
  type RevertMatchedCodeResult,
  type StagingActionResult,
} from "./contract.ts";
import type { MigrationExecutor } from "./runner.ts";

export type StagingVolumeMetadata = {
  readonly id: string;
  readonly baseVfsSeq: number;
  readonly baseDataVersion: number;
  readonly startedAt: number;
};

function parseStagingMetadata(raw: unknown): StagingVolumeMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    !obj.id ||
    typeof obj.baseVfsSeq !== "number" ||
    !Number.isInteger(obj.baseVfsSeq) ||
    obj.baseVfsSeq < 0 ||
    typeof obj.baseDataVersion !== "number" ||
    !Number.isInteger(obj.baseDataVersion) ||
    obj.baseDataVersion < 1 ||
    typeof obj.startedAt !== "number" ||
    !Number.isFinite(obj.startedAt)
  ) {
    return null;
  }
  return {
    id: obj.id,
    baseVfsSeq: obj.baseVfsSeq,
    baseDataVersion: obj.baseDataVersion,
    startedAt: obj.startedAt,
  };
}

export type AppMigrationServiceDeps = {
  readonly window?: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly workspace: () => Promise<Workspace>;
  readonly agentTurns?: AppAgentTurnTracker;
  readonly executor: MigrationExecutor;
  readonly stepTimeoutMs?: number;
  readonly onChanged?: (tabId: string) => void;
};

export class AppMigrationService {
  private readonly activeMigrations = new Set<string>();
  private readonly agentTurns: AppAgentTurnTracker;
  private readonly stepTimeoutMs: number;
  private readonly smokeTimeoutMs: number;
  private readonly unsubscribeStagingChanges: () => void;

  constructor(private readonly deps: AppMigrationServiceDeps) {
    this.agentTurns = deps.agentTurns ?? new AppAgentTurnTracker();
    this.agentTurns.setStagingIdResolver(async (tabId) => {
      const staging = await this.readStagingMetadata(tabId);
      return staging?.id ?? null;
    });
    this.unsubscribeStagingChanges = deps.artifacts.appVfs.onVolumeChange(
      STAGING_VOLUME_ID,
      (tabId) => {
        this.emitChanged(tabId);
      },
    );
    const envTimeout = Number(process.env.SCOPE_TEST_MIGRATION_TIMEOUT_MS);
    this.stepTimeoutMs =
      deps.stepTimeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0
        ? envTimeout
        : DEFAULT_MIGRATION_STEP_TIMEOUT_MS);
    this.smokeTimeoutMs = Math.min(this.stepTimeoutMs, 10_000);
  }

  private async readStagingMetadata(tabId: string): Promise<StagingVolumeMetadata | null> {
    const info = await this.deps.artifacts.appVfs.readVolumeMetadata(tabId, STAGING_VOLUME_ID);
    return info ? parseStagingMetadata(info.metadata) : null;
  }

  private activeAgentTurnError(tabId: string, actionLabel: string): string | null {
    if (!this.agentTurns.has(tabId)) return null;
    return `Cannot ${actionLabel} while an agent turn is running on this app. Wait for the turn to finish or stop it first.`;
  }

  setAgentTurn(input: AppAgentTurnUpdate): void {
    this.agentTurns.set(input);
  }

  private emitChanged(tabId: string): void {
    this.deps.onChanged?.(tabId);
    sendAppEvent(this.deps.window, { type: "migration-changed", tabId });
  }

  private emitCanvasChanged(tabId: string, version: number): void {
    const win = this.deps.window;
    if (win && !win.isDestroyed()) {
      win.webContents.send("scope:canvas-changed", {
        tabId,
        target: { card: APP_CARD_ID },
        version,
        actor: "person",
      } satisfies CanvasChanged);
    }
  }

  private async buildStagingSummary(
    tabId: string,
    session: StagingVolumeMetadata,
    targetDataVersion: number,
  ): Promise<AppStagingSummary> {
    const [diff, snapshot] = await Promise.all([
      this.deps.artifacts.appVfs.diffVolumes(tabId, LIVE_VOLUME_ID, STAGING_VOLUME_ID),
      this.deps.artifacts.appVfs.snapshot(tabId, STAGING_VOLUME_ID),
    ]);
    let fileCount = 0;
    let totalBytes = 0;
    for (const entry of snapshot.entries) {
      if (!entry.folder) {
        fileCount += 1;
        totalBytes += entry.size;
      }
    }
    return {
      active: true,
      startedAt: session.startedAt,
      baseDataVersion: session.baseDataVersion,
      targetDataVersion,
      diff,
      entries: snapshot.entries,
      fileCount,
      totalBytes,
    };
  }

  /** Resolves the SQLite `'staging'` VFS backend for Edit-mode agent `vfs_*` tools when staging is active. */
  async resolveAgentVfsBackend(
    tabId: string,
    _turnId?: string | null,
  ): Promise<VfsBackendResolution | null> {
    const turn = this.agentTurns.get(tabId);
    const session = await this.readStagingMetadata(tabId);
    if (turn) {
      const boundStagingId = await turn.boundStagingId;
      if (boundStagingId !== null) {
        if (!session || session.id !== boundStagingId) {
          return {
            error:
              "The staging migration copy for this turn is no longer active. Refusing to fall back to live app files.",
          };
        }
        return {
          backend: this.deps.artifacts.appVfs.volumeBackend(tabId, STAGING_VOLUME_ID),
          staging: true,
          sessionId: session.id,
        };
      }
      if (session) {
        return {
          error:
            "A staging migration copy started mid-turn. Wait for this turn to finish before switching between live and staged app files.",
        };
      }
      return null;
    }
    if (!session) return null;
    return {
      backend: this.deps.artifacts.appVfs.volumeBackend(tabId, STAGING_VOLUME_ID),
      staging: true,
      sessionId: session.id,
    };
  }

  async getStatus(tabId: string): Promise<AppMigrationStatus> {
    const { card } = await resolveAppCard(this.deps.workspace, this.deps.artifacts, tabId);
    const content = card?.content ?? {};
    const [dataState, checkpoints, stagingMetadata] = await Promise.all([
      this.deps.artifacts.appMigrations.readDataState(tabId),
      this.deps.artifacts.appMigrations.listCheckpoints(tabId),
      this.readStagingMetadata(tabId),
    ]);
    const compat = evaluateAppCompatibility(content, dataState.dataVersion);

    const pendingSteps: number[] = [];
    if (compat.codeDataVersion > compat.hostDataVersion) {
      for (let step = compat.hostDataVersion + 1; step <= compat.codeDataVersion; step++) {
        pendingSteps.push(step);
      }
    }
    const missingSteps =
      compat.codeDataVersion > compat.hostDataVersion
        ? missingMigrationSteps(content, compat.hostDataVersion, compat.codeDataVersion)
        : [];

    const matchingCheckpoint =
      checkpoints.find((cp) => cp.dataVersion === compat.codeDataVersion) ?? null;

    const staging = stagingMetadata
      ? await this.buildStagingSummary(tabId, stagingMetadata, compat.codeDataVersion)
      : null;

    return {
      tabId,
      apiStatus: compat.apiStatus,
      codeApi: compat.codeApi,
      minSupportedApi: MIN_SUPPORTED_API,
      currentApi: CURRENT_API,
      codeDataVersion: compat.codeDataVersion,
      hostDataVersion: compat.hostDataVersion,
      state: compat.state,
      pendingSteps,
      missingSteps,
      checkpoints,
      matchingCheckpointId: matchingCheckpoint?.id ?? null,
      canRevertToMatchedCode: dataState.hasMatchedCode,
      staging,
    };
  }

  async runMigration(
    tabId: string,
    { dryRun }: { dryRun: boolean },
  ): Promise<MigrationDryRunResult | MigrationApplyResult> {
    const started = Date.now();
    if (this.activeMigrations.has(tabId)) {
      return {
        ok: false,
        fromVersion: 1,
        toVersion: 1,
        phase: "prepare",
        failedStep: null,
        error: "Another migration operation is already running for this app.",
        durationMs: Date.now() - started,
      };
    }
    const turnBlocked = this.activeAgentTurnError(tabId, "run a migration");
    if (turnBlocked) {
      return {
        ok: false,
        fromVersion: 1,
        toVersion: 1,
        phase: "prepare",
        failedStep: null,
        error: turnBlocked,
        durationMs: Date.now() - started,
      };
    }

    this.activeMigrations.add(tabId);
    const runId = randomUUID();
    const migrateVol = migrateVolumeId(runId);
    const smokeVol = smokeVolumeId(runId);
    let migrateVolumeCreated = false;
    try {
      await requireAppTab(this.deps.workspace, tabId);
      const [dataState, card] = await Promise.all([
        this.deps.artifacts.appMigrations.readDataState(tabId),
        this.deps.artifacts.canvases.card(tabId, APP_CARD_ID),
      ]);
      const initialHostDataVersion = dataState.dataVersion;
      if (!card) {
        return {
          ok: false,
          fromVersion: initialHostDataVersion,
          toVersion: initialHostDataVersion,
          phase: "prepare",
          failedStep: null,
          error: "This app card is no longer available.",
          durationMs: Date.now() - started,
        };
      }

      const compat = evaluateAppCompatibility(card.content, initialHostDataVersion);
      const { parts, codeDataVersion } = compat;
      if (compat.apiStatus !== "supported") {
        return {
          ok: false,
          fromVersion: initialHostDataVersion,
          toVersion: codeDataVersion,
          phase: "prepare",
          failedStep: null,
          error: `App API v${compat.codeApi} is not supported by this version of Scope.`,
          durationMs: Date.now() - started,
        };
      }
      if (codeDataVersion <= initialHostDataVersion) {
        return {
          ok: false,
          fromVersion: initialHostDataVersion,
          toVersion: codeDataVersion,
          phase: "prepare",
          failedStep: null,
          error: `No forward migration is needed (code v${codeDataVersion}, live data v${initialHostDataVersion}).`,
          durationMs: Date.now() - started,
        };
      }

      const missing = missingMigrationSteps(card.content, initialHostDataVersion, codeDataVersion);
      if (missing.length > 0) {
        return {
          ok: false,
          fromVersion: initialHostDataVersion,
          toVersion: codeDataVersion,
          phase: "prepare",
          failedStep: missing[0]!,
          error: `Missing migration script(s) for version(s): ${missing.join(", ")}.`,
          durationMs: Date.now() - started,
        };
      }

      // 1. Atomically capture (dataVersion, vfsSeq) and zero-copy clone 'live' -> 'migrate:<runId>'.
      const cloned = await this.deps.artifacts.appMigrations.cloneLiveToVolume(tabId, migrateVol);
      migrateVolumeCreated = true;
      const hostDataVersion = cloned.dataVersion;
      if (hostDataVersion !== initialHostDataVersion) {
        return {
          ok: false,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          phase: "prepare",
          failedStep: null,
          error: `Live data version changed while preparing migration (expected v${initialHostDataVersion}, found v${hostDataVersion}). Retry the migration.`,
          durationMs: Date.now() - started,
        };
      }

      const migrationByVersion = new Map(parts.migrations.map((m) => [m.targetVersion, m]));
      const steps: { targetVersion: number; js: string }[] = [];
      for (let step = hostDataVersion + 1; step <= codeDataVersion; step++) {
        const record = migrationByVersion.get(step)!;
        steps.push({ targetVersion: step, js: record.js });
      }

      // 2. Prepare offscreen smoke-boot HTML for the new app code against a throwaway SQLite clone.
      const grantsSnapshot = await this.deps.artifacts.appCapabilities.readGrants(tabId);
      const smokeGrants: Record<string, boolean> = {};
      for (const def of CAPABILITIES) {
        smokeGrants[def.id] = grantsSnapshot.grants[def.id].enabled;
      }
      // Ensure smoke-boot can exercise VFS reads against the migrated clone even if vfs was toggled.
      smokeGrants.vfs = true;
      const smokeChannel = parts.screens.length > 0 ? randomUUID() : undefined;
      const smokeHtml =
        parts.screens.length > 0 && smokeChannel
          ? assemblePrototypeHtml(card.content, {
              assetBaseUrl: PROTOTYPE_ASSETS,
              channel: smokeChannel,
              preview: false,
              capabilities: smokeGrants,
            })
          : undefined;

      const callVfs = (volumeId: string, method: string, args: unknown): Promise<unknown> => {
        if (volumeId !== migrateVol && volumeId !== smokeVol) {
          return Promise.reject(
            new FileError("InvalidOperation", "/", "Unauthorized migration VFS volume."),
          );
        }
        return dispatchVfsMethod(
          bindVfsBackend(this.deps.artifacts.appVfs.volumeBackend(tabId, volumeId), tabId),
          method,
          args,
          { author: "person", allowRestore: false },
        );
      };

      // 3. Run pending migration scripts in VFS-only sandbox + smoke-boot offscreen over SQLite volumes.
      const outcome = await this.deps.executor.run({
        tabId,
        migrateVolumeId: migrateVol,
        steps,
        ...(smokeHtml && smokeChannel
          ? {
              smokeVolumeId: smokeVol,
              smokeHtml,
              smokeChannel,
              smokeGrants,
              prepareSmokeVolume: async () => {
                await this.deps.artifacts.appVfs.cloneVolume(tabId, migrateVol, smokeVol);
              },
              cleanupSmokeVolume: async () => {
                await this.deps.artifacts.appVfs.deleteVolume(tabId, smokeVol);
              },
            }
          : {}),
        stepTimeoutMs: this.stepTimeoutMs,
        smokeTimeoutMs: this.smokeTimeoutMs,
        callVfs,
      });

      if (!outcome.ok) {
        const durationMs = Date.now() - started;
        await this.deps.artifacts.appCapabilities.recordLog({
          tabId,
          actor: "person",
          capability: "migration",
          method: dryRun ? "dry_run" : "migrate",
          args: {
            fromVersion: hostDataVersion,
            toVersion: codeDataVersion,
            phase: outcome.phase,
            failedStep: outcome.failedStep,
          },
          durationMs,
          status: "error",
          detail: outcome.error,
        });
        return {
          ok: false,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          phase: outcome.phase,
          failedStep: outcome.failedStep,
          error: outcome.error,
          ...(outcome.errors ? { errors: outcome.errors } : {}),
          durationMs,
        };
      }

      const diff = await this.deps.artifacts.appVfs.diffVolumes(tabId, LIVE_VOLUME_ID, migrateVol);
      const stepsRun = steps.map((s) => s.targetVersion);

      if (dryRun) {
        const durationMs = Date.now() - started;
        await this.deps.artifacts.appCapabilities.recordLog({
          tabId,
          actor: "person",
          capability: "migration",
          method: "dry_run",
          args: {
            fromVersion: hostDataVersion,
            toVersion: codeDataVersion,
            added: diff.added.length,
            modified: diff.modified.length,
            deleted: diff.deleted.length,
          },
          durationMs,
          status: "ok",
        });
        return {
          ok: true,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          stepsRun,
          diff,
          smokeBootOk: true,
          durationMs,
        };
      }

      // 4. Re-check active agent turn before mutating live VFS or clearing staging.
      const swapTurnBlocked = this.activeAgentTurnError(tabId, "apply a migration");
      if (swapTurnBlocked) {
        return {
          ok: false,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          phase: "swap",
          failedStep: null,
          error: swapTurnBlocked,
          durationMs: Date.now() - started,
        };
      }

      // 5. Atomic swap: verify data_version, VFS seq, and card revision, then commit volume to live.
      try {
        const swapped = await this.deps.artifacts.appMigrations.commitVolumeWithCheckpoint({
          tabId,
          sourceVolumeId: migrateVol,
          expectedDataVersion: cloned.dataVersion,
          expectedVfsSeq: cloned.vfsSeq,
          expectedCardVersion: card.version,
          targetDataVersion: codeDataVersion,
          label: `Before migration v${hostDataVersion} → v${codeDataVersion}`,
        });
        const durationMs = Date.now() - started;
        await this.deps.artifacts.appCapabilities.recordLog({
          tabId,
          actor: "person",
          capability: "migration",
          method: "migrate",
          args: {
            fromVersion: hostDataVersion,
            toVersion: codeDataVersion,
            added: diff.added.length,
            modified: diff.modified.length,
            deleted: diff.deleted.length,
            checkpointId: swapped.checkpoint.id,
          },
          durationMs,
          status: "ok",
        });
        this.emitChanged(tabId);
        return {
          ok: true,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          stepsRun,
          diff,
          checkpoint: swapped.checkpoint,
          durationMs,
        };
      } catch (swapError) {
        const durationMs = Date.now() - started;
        const message =
          swapError instanceof Error ? swapError.message : "Atomic migration swap failed.";
        await this.deps.artifacts.appCapabilities.recordLog({
          tabId,
          actor: "person",
          capability: "migration",
          method: "migrate",
          args: { fromVersion: hostDataVersion, toVersion: codeDataVersion, phase: "swap" },
          durationMs,
          status: "error",
          detail: message,
        });
        return {
          ok: false,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          phase: "swap",
          failedStep: null,
          error: message,
          durationMs,
        };
      }
    } finally {
      if (migrateVolumeCreated) {
        await this.deps.artifacts.appVfs.deleteVolume(tabId, smokeVol).catch(() => {});
        await this.deps.artifacts.appVfs.deleteVolume(tabId, migrateVol).catch(() => {});
      }
      this.activeMigrations.delete(tabId);
    }
  }

  async restoreCheckpoint(tabId: string, checkpointId: number): Promise<RestoreCheckpointResult> {
    const started = Date.now();
    if (this.activeMigrations.has(tabId)) {
      return { ok: false, error: "Another migration operation is already running for this app." };
    }
    const turnBlocked = this.activeAgentTurnError(tabId, "restore a checkpoint");
    if (turnBlocked) return { ok: false, error: turnBlocked };

    this.activeMigrations.add(tabId);
    try {
      await requireAppTab(this.deps.workspace, tabId);
      const result = await this.deps.artifacts.appMigrations.restoreCheckpoint({
        tabId,
        checkpointId,
      });
      if (!result.ok) {
        await this.deps.artifacts.appCapabilities.recordLog({
          tabId,
          actor: "person",
          capability: "migration",
          method: "rollback",
          args: { checkpointId },
          durationMs: Date.now() - started,
          status: "error",
          detail: result.error,
        });
        return result;
      }

      if (result.codeChanged) {
        this.emitCanvasChanged(tabId, result.cardVersion);
      }
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId,
        actor: "person",
        capability: "migration",
        method: "rollback",
        args: {
          checkpointId,
          dataVersion: result.dataVersion,
          codeChanged: result.codeChanged,
        },
        durationMs: Date.now() - started,
        status: "ok",
      });
      this.emitChanged(tabId);
      return result;
    } finally {
      this.activeMigrations.delete(tabId);
    }
  }

  async revertToMatchedCode(tabId: string): Promise<RevertMatchedCodeResult> {
    const started = Date.now();
    if (this.activeMigrations.has(tabId)) {
      return { ok: false, error: "Another migration operation is already running for this app." };
    }
    const turnBlocked = this.activeAgentTurnError(tabId, "revert to the previous app version");
    if (turnBlocked) return { ok: false, error: turnBlocked };

    this.activeMigrations.add(tabId);
    try {
      await requireAppTab(this.deps.workspace, tabId);
      const result = await this.deps.artifacts.appMigrations.revertToMatchedCode({
        tabId,
      });
      if (!result.ok) {
        await this.deps.artifacts.appCapabilities.recordLog({
          tabId,
          actor: "person",
          capability: "migration",
          method: "revert_code",
          args: {},
          durationMs: Date.now() - started,
          status: "error",
          detail: result.error,
        });
        return result;
      }

      if (result.codeChanged) {
        this.emitCanvasChanged(tabId, result.cardVersion);
      }
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId,
        actor: "person",
        capability: "migration",
        method: "revert_code",
        args: {
          dataVersion: result.dataVersion,
          codeChanged: result.codeChanged,
        },
        durationMs: Date.now() - started,
        status: "ok",
      });
      this.emitChanged(tabId);
      return result;
    } finally {
      this.activeMigrations.delete(tabId);
    }
  }

  async deleteCheckpoint(tabId: string, checkpointId: number): Promise<DeleteCheckpointResult> {
    const started = Date.now();
    if (this.activeMigrations.has(tabId)) {
      return { ok: false, error: "Another migration operation is already running for this app." };
    }

    this.activeMigrations.add(tabId);
    try {
      await requireAppTab(this.deps.workspace, tabId);
      const result = await this.deps.artifacts.appMigrations.deleteCheckpoint({
        tabId,
        checkpointId,
      });
      if (!result.ok) {
        await this.deps.artifacts.appCapabilities.recordLog({
          tabId,
          actor: "person",
          capability: "migration",
          method: "delete_checkpoint",
          args: { checkpointId },
          durationMs: Date.now() - started,
          status: "error",
          detail: result.error,
        });
        return result;
      }
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId,
        actor: "person",
        capability: "migration",
        method: "delete_checkpoint",
        args: { checkpointId, label: result.label },
        durationMs: Date.now() - started,
        status: "ok",
      });
      this.emitChanged(tabId);
      return { ok: true, deletedId: result.deletedId, status: await this.getStatus(tabId) };
    } finally {
      this.activeMigrations.delete(tabId);
    }
  }

  async startStagingCopy(tabId: string): Promise<StagingActionResult> {
    const started = Date.now();
    if (this.activeMigrations.has(tabId)) {
      return { ok: false, error: "Another migration operation is already running for this app." };
    }
    const turnBlocked = this.activeAgentTurnError(tabId, "start a staging copy");
    if (turnBlocked) return { ok: false, error: turnBlocked };

    this.activeMigrations.add(tabId);
    try {
      await requireAppTab(this.deps.workspace, tabId);
      const existing = await this.readStagingMetadata(tabId);
      if (existing) {
        return { ok: true, status: await this.getStatus(tabId) };
      }
      const cloned =
        await this.deps.artifacts.appMigrations.cloneLiveToVolume<StagingVolumeMetadata>(
          tabId,
          STAGING_VOLUME_ID,
          {
            buildMetadata: ({ vfsSeq, dataVersion, now }) => ({
              id: randomUUID(),
              baseVfsSeq: vfsSeq,
              baseDataVersion: dataVersion,
              startedAt: now,
            }),
          },
        );
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId,
        actor: "person",
        capability: "migration",
        method: "staging_start",
        args: {
          baseDataVersion: cloned.dataVersion,
          baseVfsSeq: cloned.vfsSeq,
          entryCount: cloned.entryCount,
        },
        durationMs: Date.now() - started,
        status: "ok",
      });
      this.emitChanged(tabId);
      return { ok: true, status: await this.getStatus(tabId) };
    } catch (failure) {
      return {
        ok: false,
        error: failure instanceof Error ? failure.message : "Could not start staging copy.",
      };
    } finally {
      this.activeMigrations.delete(tabId);
    }
  }

  async stagingRead(
    tabId: string,
    rawRef: unknown,
    limit?: number,
  ): Promise<
    | { readonly ok: true; readonly result: VfsReadResult }
    | { readonly ok: false; readonly error: string; readonly code?: string }
  > {
    await requireAppTab(this.deps.workspace, tabId);
    const session = await this.readStagingMetadata(tabId);
    if (!session) {
      return { ok: false, error: "No active staging migration copy for this app." };
    }
    try {
      const result = await this.deps.artifacts.appVfs.read(
        tabId,
        parseVfsRef(rawRef),
        limit,
        STAGING_VOLUME_ID,
      );
      return { ok: true, result };
    } catch (failure) {
      return {
        ok: false,
        error: failure instanceof Error ? failure.message : "Could not read staged file.",
        ...(failure instanceof FileError ? { code: failure.reason } : {}),
      };
    }
  }

  async applyStagingCopy(tabId: string): Promise<StagingActionResult> {
    const started = Date.now();
    if (this.activeMigrations.has(tabId)) {
      return { ok: false, error: "Another migration operation is already running for this app." };
    }
    const turnBlocked = this.activeAgentTurnError(tabId, "apply the staging migration copy");
    if (turnBlocked) return { ok: false, error: turnBlocked };

    this.activeMigrations.add(tabId);
    try {
      const { card } = await resolveAppCard(this.deps.workspace, this.deps.artifacts, tabId);
      const session = await this.readStagingMetadata(tabId);
      if (!session) {
        return { ok: false, error: "No active staging migration copy to apply." };
      }
      if (!card) return { ok: false, error: "This app card is no longer available." };
      const codeDataVersion = prototypeParts(card.content).meta.dataVersion;
      const diff = await this.deps.artifacts.appVfs.diffVolumes(
        tabId,
        LIVE_VOLUME_ID,
        STAGING_VOLUME_ID,
      );
      const label =
        codeDataVersion !== session.baseDataVersion
          ? `Before agent copy migration (v${session.baseDataVersion} → v${codeDataVersion})`
          : `Before agent copy migration (v${session.baseDataVersion})`;
      const swapped = await this.deps.artifacts.appMigrations.commitVolumeWithCheckpoint({
        tabId,
        sourceVolumeId: STAGING_VOLUME_ID,
        expectedDataVersion: session.baseDataVersion,
        expectedVfsSeq: session.baseVfsSeq,
        targetDataVersion: codeDataVersion,
        label,
      });
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId,
        actor: "person",
        capability: "migration",
        method: "staging_apply",
        args: {
          fromVersion: session.baseDataVersion,
          toVersion: codeDataVersion,
          added: diff.added.length,
          modified: diff.modified.length,
          deleted: diff.deleted.length,
          checkpointId: swapped.checkpoint.id,
        },
        durationMs: Date.now() - started,
        status: "ok",
      });
      this.emitChanged(tabId);
      return { ok: true, status: await this.getStatus(tabId), checkpoint: swapped.checkpoint };
    } catch (failure) {
      const error =
        failure instanceof Error ? failure.message : "Could not apply staging migration copy.";
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId,
        actor: "person",
        capability: "migration",
        method: "staging_apply",
        args: {},
        durationMs: Date.now() - started,
        status: "error",
        detail: error,
      });
      return { ok: false, error };
    } finally {
      this.activeMigrations.delete(tabId);
    }
  }

  async discardStagingCopy(tabId: string): Promise<StagingActionResult> {
    const started = Date.now();
    if (this.activeMigrations.has(tabId)) {
      return { ok: false, error: "Another migration operation is already running for this app." };
    }
    const turnBlocked = this.activeAgentTurnError(tabId, "discard the staging migration copy");
    if (turnBlocked) return { ok: false, error: turnBlocked };

    this.activeMigrations.add(tabId);
    try {
      await requireAppTab(this.deps.workspace, tabId);
      const existed = await this.deps.artifacts.appVfs.deleteVolume(tabId, STAGING_VOLUME_ID);
      if (existed) {
        await this.deps.artifacts.appCapabilities.recordLog({
          tabId,
          actor: "person",
          capability: "migration",
          method: "staging_discard",
          args: {},
          durationMs: Date.now() - started,
          status: "ok",
        });
        this.emitChanged(tabId);
      }
      return { ok: true, status: await this.getStatus(tabId) };
    } finally {
      this.activeMigrations.delete(tabId);
    }
  }

  cancelTabs(ids: readonly string[]): void {
    this.agentTurns.clearTabs(ids);
  }

  dispose(): void {
    this.unsubscribeStagingChanges();
    this.agentTurns.setStagingIdResolver(null);
    this.agentTurns.clear();
    this.deps.executor.close();
  }
}
