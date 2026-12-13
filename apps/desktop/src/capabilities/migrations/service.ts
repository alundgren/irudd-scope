import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import { Schema } from "effect";
import { APP_TAB_TYPE, type CanvasChanged } from "../../canvas-records/contract.ts";
import type { ArtifactStore } from "../../library/store.ts";
import { assemblePrototypeHtml, prototypeParts } from "../../prototype/assemble.ts";
import {
  CURRENT_API,
  MIN_SUPPORTED_API,
  checkAppApiCompatibility,
  missingMigrationSteps,
} from "../../prototype/contract.ts";
import { PROTOTYPE_ASSETS } from "../../prototype/frame.ts";
import type { Tab, Workspace } from "../../workspace/contract.ts";
import type { AppAgentTurnUpdate } from "../contract.ts";
import { CAPABILITIES } from "../registry.ts";
import type { VfsBackendResolution } from "../vfs/agent-tools.ts";
import { MemoryVfs, type MemoryVfsSerializedEntry } from "../vfs/memory.ts";
import { FileError } from "../vfs/paths.ts";
import type { AppVfsBackend, VfsAuthor, VfsOp, VfsReadResult, VfsRef } from "../vfs/types.ts";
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
import { computeVfsDiff } from "./diff.ts";
import type { MigrationExecutor } from "./runner.ts";

const AppTabCardState = Schema.Struct({
  version: Schema.Literal(1),
  data: Schema.Struct({
    cardId: Schema.String,
  }),
});

type StagingSession = {
  readonly id: string;
  readonly tabId: string;
  readonly startedAt: number;
  readonly baseDataVersion: number;
  readonly baseVfsSeq: number;
  readonly baseEntries: readonly MemoryVfsSerializedEntry[];
  readonly vfs: MemoryVfs;
  readonly backend: AppVfsBackend;
};

type ActiveMigrationAgentTurn = {
  readonly turnId: string | null;
  readonly boundStagingId: string | null;
};

function createStagingBackend(
  expectedTabId: string,
  vfs: MemoryVfs,
  onMutated: () => void,
): AppVfsBackend {
  const checkTab = (tabId: string) => {
    if (tabId !== expectedTabId) {
      throw new FileError("InvalidOperation", "/", "Staging VFS belongs to another tab.");
    }
  };
  return {
    stat: async (tabId, ref) => {
      checkTab(tabId);
      return vfs.stat(ref);
    },
    list: async (tabId, ref = "/") => {
      checkTab(tabId);
      return vfs.list(ref);
    },
    walk: async (tabId, ref = "/") => {
      checkTab(tabId);
      return vfs.walk(ref);
    },
    read: async (tabId, ref, limit) => {
      checkTab(tabId);
      return vfs.read(ref, limit);
    },
    readRange: async (tabId, ref, start, length) => {
      checkTab(tabId);
      return vfs.readRange(ref, start, length);
    },
    history: async (tabId, ref) => {
      checkTab(tabId);
      return vfs.history(ref);
    },
    snapshot: async (tabId) => {
      checkTab(tabId);
      return vfs.snapshot();
    },
    recentDeletes: async (tabId) => {
      checkTab(tabId);
      return vfs.recentDeletes();
    },
    apply: async (tabId, ops: readonly VfsOp[], author: VfsAuthor) => {
      checkTab(tabId);
      const res = vfs.apply(ops, author);
      onMutated();
      return res;
    },
    watch: (tabId, listener) => {
      checkTab(tabId);
      return vfs.watch(listener);
    },
    watchDeleted: (tabId, listener) => {
      checkTab(tabId);
      return vfs.watchDeleted(listener);
    },
  };
}

function parseVfsRef(value: unknown): VfsRef {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.path === "string") return { path: obj.path };
    if (typeof obj.id === "number" && Number.isInteger(obj.id) && obj.id >= 0) {
      return { id: obj.id };
    }
  }
  throw new FileError("InvalidPath", "", "VFS reference must be a path string or { id }.");
}

export type AppMigrationServiceDeps = {
  readonly window?: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly workspace: () => Promise<Workspace>;
  readonly executor: MigrationExecutor;
  readonly stepTimeoutMs?: number;
  readonly onChanged?: (tabId: string) => void;
};

export class AppMigrationService {
  private readonly staging = new Map<string, StagingSession>();
  private readonly activeMigrations = new Set<string>();
  private readonly activeAgentTurns = new Map<string, ActiveMigrationAgentTurn>();
  private readonly stepTimeoutMs: number;
  private readonly smokeTimeoutMs: number;

  constructor(private readonly deps: AppMigrationServiceDeps) {
    const envTimeout = Number(process.env.SCOPE_TEST_MIGRATION_TIMEOUT_MS);
    this.stepTimeoutMs =
      deps.stepTimeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0
        ? envTimeout
        : DEFAULT_MIGRATION_STEP_TIMEOUT_MS);
    this.smokeTimeoutMs = Math.min(this.stepTimeoutMs, 10_000);
  }

  private activeAgentTurnError(tabId: string, actionLabel: string): string | null {
    if (!this.activeAgentTurns.has(tabId)) return null;
    return `Cannot ${actionLabel} while an agent turn is running on this app. Wait for the turn to finish or stop it first.`;
  }

  setAgentTurn(input: AppAgentTurnUpdate): void {
    if (input.active) {
      this.activeAgentTurns.set(input.tabId, {
        turnId: input.causeId ?? null,
        boundStagingId: this.staging.get(input.tabId)?.id ?? null,
      });
    } else {
      this.activeAgentTurns.delete(input.tabId);
    }
  }

  private emitChanged(tabId: string): void {
    this.deps.onChanged?.(tabId);
    const win = this.deps.window;
    if (win && !win.isDestroyed()) {
      win.webContents.send("scope:app-migration-changed", { tabId });
    }
  }

  private emitCanvasChanged(tabId: string, cardId: string, version: number): void {
    const win = this.deps.window;
    if (win && !win.isDestroyed()) {
      win.webContents.send("scope:canvas-changed", {
        tabId,
        target: { card: cardId },
        version,
        actor: "person",
      } satisfies CanvasChanged);
    }
  }

  private async requireAppTab(tabId: string): Promise<{ tab: Tab; cardId: string }> {
    const ws = await this.deps.workspace();
    const tab = ws.tabs.find((entry) => entry.id === tabId);
    if (!tab || tab.type !== APP_TAB_TYPE) {
      throw new Error("This app tab is no longer open.");
    }
    const decoded = Schema.decodeUnknownSync(AppTabCardState)(tab.state);
    return { tab, cardId: decoded.data.cardId };
  }

  private buildStagingSummary(
    session: StagingSession,
    targetDataVersion: number,
  ): AppStagingSummary {
    const currentEntries = session.vfs.exportEntries();
    const diff = computeVfsDiff(session.baseEntries, currentEntries);
    const snapshot = session.vfs.snapshot();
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

  /** Resolves the staging VFS backend for Edit-mode agent `vfs_*` tools when staging is active. */
  resolveAgentVfsBackend(tabId: string, _turnId?: string | null): VfsBackendResolution | null {
    const turn = this.activeAgentTurns.get(tabId);
    const session = this.staging.get(tabId);
    if (turn) {
      if (turn.boundStagingId !== null) {
        if (!session || session.id !== turn.boundStagingId) {
          return {
            error:
              "The staging migration copy for this turn is no longer active. Refusing to fall back to live app files.",
          };
        }
        return { backend: session.backend, staging: true, sessionId: session.id };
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
    return { backend: session.backend, staging: true, sessionId: session.id };
  }

  async getStatus(tabId: string): Promise<AppMigrationStatus> {
    const { cardId } = await this.requireAppTab(tabId);
    const card = await this.deps.artifacts.canvases.card(tabId, cardId);
    const content = card?.content ?? {};
    const parts = prototypeParts(content);
    const apiStatus = checkAppApiCompatibility(parts.meta.api);
    const codeDataVersion = parts.meta.dataVersion;
    const dataState = await this.deps.artifacts.appMigrations.readDataState(tabId);
    const hostDataVersion = dataState.dataVersion;

    const pendingSteps: number[] = [];
    if (codeDataVersion > hostDataVersion) {
      for (let step = hostDataVersion + 1; step <= codeDataVersion; step++) {
        pendingSteps.push(step);
      }
    }
    const missingSteps =
      codeDataVersion > hostDataVersion
        ? missingMigrationSteps(content, hostDataVersion, codeDataVersion)
        : [];

    const state =
      apiStatus !== "supported"
        ? "unsupported-api"
        : codeDataVersion > hostDataVersion
          ? "migration-needed"
          : codeDataVersion < hostDataVersion
            ? "code-behind-data"
            : "ready";

    let hasMatchedCode = dataState.hasMatchedCode;
    if (
      state === "ready" &&
      card &&
      (dataState.lastMatchedCodeVersion !== card.version || !dataState.hasMatchedCode)
    ) {
      await this.deps.artifacts.appMigrations
        .recordMatchedCode(tabId, hostDataVersion, card.version, card.content)
        .then(() => {
          hasMatchedCode = true;
        })
        .catch(() => {});
    }

    const checkpoints = await this.deps.artifacts.appMigrations.listCheckpoints(tabId);
    const matchingCheckpoint = checkpoints.find((cp) => cp.dataVersion === codeDataVersion) ?? null;
    const stagingSession = this.staging.get(tabId);

    return {
      tabId,
      apiStatus,
      codeApi: parts.meta.api,
      minSupportedApi: MIN_SUPPORTED_API,
      currentApi: CURRENT_API,
      codeDataVersion,
      hostDataVersion,
      state,
      pendingSteps,
      missingSteps,
      checkpoints,
      matchingCheckpointId: matchingCheckpoint?.id ?? null,
      canRevertToMatchedCode: hasMatchedCode,
      staging: stagingSession ? this.buildStagingSummary(stagingSession, codeDataVersion) : null,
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
    try {
      const { cardId } = await this.requireAppTab(tabId);
      const liveSnapshot = await this.deps.artifacts.appMigrations.exportLiveVfsSnapshot(tabId);
      const hostDataVersion = liveSnapshot.dataVersion;
      const card = await this.deps.artifacts.canvases.card(tabId, cardId);
      if (!card) {
        return {
          ok: false,
          fromVersion: hostDataVersion,
          toVersion: hostDataVersion,
          phase: "prepare",
          failedStep: null,
          error: "This app card is no longer available.",
          durationMs: Date.now() - started,
        };
      }

      const parts = prototypeParts(card.content);
      const codeDataVersion = parts.meta.dataVersion;
      if (checkAppApiCompatibility(parts.meta.api) !== "supported") {
        return {
          ok: false,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          phase: "prepare",
          failedStep: null,
          error: `App API v${parts.meta.api} is not supported by this version of Scope.`,
          durationMs: Date.now() - started,
        };
      }
      if (codeDataVersion <= hostDataVersion) {
        return {
          ok: false,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          phase: "prepare",
          failedStep: null,
          error: `No forward migration is needed (code v${codeDataVersion}, live data v${hostDataVersion}).`,
          durationMs: Date.now() - started,
        };
      }

      const missing = missingMigrationSteps(card.content, hostDataVersion, codeDataVersion);
      if (missing.length > 0) {
        return {
          ok: false,
          fromVersion: hostDataVersion,
          toVersion: codeDataVersion,
          phase: "prepare",
          failedStep: missing[0]!,
          error: `Missing migration script(s) for version(s): ${missing.join(", ")}.`,
          durationMs: Date.now() - started,
        };
      }

      const migrationByVersion = new Map(parts.migrations.map((m) => [m.targetVersion, m]));
      const steps: { targetVersion: number; js: string }[] = [];
      for (let step = hostDataVersion + 1; step <= codeDataVersion; step++) {
        const record = migrationByVersion.get(step)!;
        steps.push({ targetVersion: step, js: record.js });
      }

      // 1. Live VFS snapshot was cloned atomically with its seq & data_version above.
      const beforeEntries = liveSnapshot.entries;

      // 2. Prepare offscreen smoke-boot HTML for the new app code against the migrated clone.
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

      // 3. Run pending migration scripts in VFS-only sandbox + smoke-boot offscreen.
      const outcome = await this.deps.executor.run({
        entries: beforeEntries,
        steps,
        ...(smokeHtml ? { smokeHtml, smokeChannel, smokeGrants } : {}),
        stepTimeoutMs: this.stepTimeoutMs,
        smokeTimeoutMs: this.smokeTimeoutMs,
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

      const diff = computeVfsDiff(beforeEntries, outcome.entries);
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

      // 5. Atomic swap: verify data_version, VFS seq, and card revision, then commit.
      try {
        const swapped = await this.deps.artifacts.appMigrations.atomicSwapWithCheckpoint({
          tabId,
          cardId,
          expectedDataVersion: liveSnapshot.dataVersion,
          expectedVfsSeq: liveSnapshot.vfsSeq,
          expectedCardVersion: card.version,
          targetDataVersion: codeDataVersion,
          label: `Before migration v${hostDataVersion} → v${codeDataVersion}`,
          migratedEntries: outcome.entries,
        });
        this.staging.delete(tabId);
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
      const { cardId } = await this.requireAppTab(tabId);
      const result = await this.deps.artifacts.appMigrations.restoreCheckpoint({
        tabId,
        cardId,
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

      this.staging.delete(tabId);
      if (result.codeChanged) {
        this.emitCanvasChanged(tabId, cardId, result.cardVersion);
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
      const { cardId } = await this.requireAppTab(tabId);
      const result = await this.deps.artifacts.appMigrations.revertToMatchedCode({
        tabId,
        cardId,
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

      this.staging.delete(tabId);
      if (result.codeChanged) {
        this.emitCanvasChanged(tabId, cardId, result.cardVersion);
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
      await this.requireAppTab(tabId);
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
      await this.requireAppTab(tabId);
      if (this.staging.has(tabId)) {
        return { ok: true, status: await this.getStatus(tabId) };
      }
      const snapshot = await this.deps.artifacts.appMigrations.exportLiveVfsSnapshot(tabId);
      const vfs = new MemoryVfs();
      vfs.loadEntries(snapshot.entries);
      const backend = createStagingBackend(tabId, vfs, () => {
        this.emitChanged(tabId);
      });
      this.staging.set(tabId, {
        id: randomUUID(),
        tabId,
        startedAt: Date.now(),
        baseDataVersion: snapshot.dataVersion,
        baseVfsSeq: snapshot.vfsSeq,
        baseEntries: snapshot.entries,
        vfs,
        backend,
      });
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId,
        actor: "person",
        capability: "migration",
        method: "staging_start",
        args: {
          baseDataVersion: snapshot.dataVersion,
          baseVfsSeq: snapshot.vfsSeq,
          entryCount: snapshot.entries.length,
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
    await this.requireAppTab(tabId);
    const session = this.staging.get(tabId);
    if (!session) {
      return { ok: false, error: "No active staging migration copy for this app." };
    }
    try {
      const result = session.vfs.read(parseVfsRef(rawRef), limit);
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
      const { cardId } = await this.requireAppTab(tabId);
      const session = this.staging.get(tabId);
      if (!session) {
        return { ok: false, error: "No active staging migration copy to apply." };
      }
      const card = await this.deps.artifacts.canvases.card(tabId, cardId);
      if (!card) return { ok: false, error: "This app card is no longer available." };
      const codeDataVersion = prototypeParts(card.content).meta.dataVersion;
      const migratedEntries = session.vfs.exportEntries();
      const diff = computeVfsDiff(session.baseEntries, migratedEntries);
      const label =
        codeDataVersion !== session.baseDataVersion
          ? `Before agent copy migration (v${session.baseDataVersion} → v${codeDataVersion})`
          : `Before agent copy migration (v${session.baseDataVersion})`;
      const swapped = await this.deps.artifacts.appMigrations.atomicSwapWithCheckpoint({
        tabId,
        cardId,
        expectedDataVersion: session.baseDataVersion,
        expectedVfsSeq: session.baseVfsSeq,
        targetDataVersion: codeDataVersion,
        label,
        migratedEntries,
      });
      this.staging.delete(tabId);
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
      await this.requireAppTab(tabId);
      const existed = this.staging.delete(tabId);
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
    for (const id of ids) {
      this.staging.delete(id);
      this.activeAgentTurns.delete(id);
    }
  }

  dispose(): void {
    this.staging.clear();
    this.activeAgentTurns.clear();
    this.deps.executor.close();
  }
}
