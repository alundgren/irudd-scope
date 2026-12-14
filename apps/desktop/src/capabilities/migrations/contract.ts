import { Schema } from "effect";
import { Uuid } from "../../workspace/contract.ts";
import type { AppApiCompatibility } from "../../prototype/contract.ts";
import type { VfsEntry } from "../vfs/types.ts";

export const MAX_APP_CHECKPOINTS_PER_TAB = 5;
export const DEFAULT_MIGRATION_STEP_TIMEOUT_MS = 15_000;
export const MIGRATION_VFS_CHANNEL = "scope:migration-vfs";

export type MigrationVfsReply =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: string; readonly code?: string; readonly path?: string };

export type ScopeMigrationBridge = {
  readonly callVfs: (token: string, method: string, args: unknown) => Promise<MigrationVfsReply>;
};

export type VfsDiffEntry = {
  readonly path: string;
  readonly folder: boolean;
  readonly beforeSize?: number;
  readonly afterSize?: number;
  readonly beforeVersion?: number;
  readonly afterVersion?: number;
};

export type VfsDiff = {
  readonly added: VfsDiffEntry[];
  readonly modified: VfsDiffEntry[];
  readonly deleted: VfsDiffEntry[];
  readonly unchangedCount: number;
};

export type AppCheckpointSummary = {
  readonly id: number;
  readonly tabId: string;
  readonly label: string;
  readonly codeVersion: number;
  readonly dataVersion: number;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly createdAt: number;
};

export type AppStagingSummary = {
  readonly active: true;
  readonly startedAt: number;
  readonly baseDataVersion: number;
  readonly targetDataVersion: number;
  readonly diff: VfsDiff;
  readonly entries: VfsEntry[];
  readonly fileCount: number;
  readonly totalBytes: number;
};

export type AppMigrationStateKind =
  | "ready"
  | "migration-needed"
  | "code-behind-data"
  | "unsupported-api";

export type AppMigrationStatus = {
  readonly tabId: string;
  readonly apiStatus: AppApiCompatibility;
  readonly codeApi: number;
  readonly minSupportedApi: number;
  readonly currentApi: number;
  readonly codeDataVersion: number;
  readonly hostDataVersion: number;
  readonly state: AppMigrationStateKind;
  readonly pendingSteps: number[];
  readonly missingSteps: number[];
  readonly checkpoints: AppCheckpointSummary[];
  readonly matchingCheckpointId: number | null;
  readonly canRevertToMatchedCode: boolean;
  readonly staging: AppStagingSummary | null;
};

export type MigrationDryRunResult =
  | {
      readonly ok: true;
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly stepsRun: number[];
      readonly diff: VfsDiff;
      readonly smokeBootOk: true;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly phase: "prepare" | "migrate" | "smoke-boot";
      readonly failedStep: number | null;
      readonly error: string;
      readonly errors?: string[];
      readonly durationMs: number;
    };

export type MigrationApplyResult =
  | {
      readonly ok: true;
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly stepsRun: number[];
      readonly diff: VfsDiff;
      readonly checkpoint: AppCheckpointSummary;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly fromVersion: number;
      readonly toVersion: number;
      readonly phase: "prepare" | "migrate" | "smoke-boot" | "swap";
      readonly failedStep: number | null;
      readonly error: string;
      readonly errors?: string[];
      readonly durationMs: number;
    };

export type RestoreCheckpointResult =
  | {
      readonly ok: true;
      readonly checkpoint: AppCheckpointSummary;
      readonly dataVersion: number;
      readonly cardVersion: number;
      readonly codeChanged: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type RevertMatchedCodeResult =
  | {
      readonly ok: true;
      readonly dataVersion: number;
      readonly cardVersion: number;
      readonly codeChanged: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type DeleteCheckpointResult =
  | {
      readonly ok: true;
      readonly deletedId: number;
      readonly status: AppMigrationStatus;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type StagingActionResult =
  | {
      readonly ok: true;
      readonly status: AppMigrationStatus;
      readonly checkpoint?: AppCheckpointSummary;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type AppMigrationChangedEvent = {
  readonly tabId: string;
};

export const AppMigrationTabRequest = Schema.Struct({
  tabId: Uuid,
});
export type AppMigrationTabRequest = typeof AppMigrationTabRequest.Type;

export const AppMigrationRunRequest = Schema.Struct({
  tabId: Uuid,
  dryRun: Schema.Boolean,
});
export type AppMigrationRunRequest = typeof AppMigrationRunRequest.Type;

export const AppRestoreCheckpointRequest = Schema.Struct({
  tabId: Uuid,
  checkpointId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type AppRestoreCheckpointRequest = typeof AppRestoreCheckpointRequest.Type;

export const AppDeleteCheckpointRequest = Schema.Struct({
  tabId: Uuid,
  checkpointId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type AppDeleteCheckpointRequest = typeof AppDeleteCheckpointRequest.Type;

export const AppStagingReadRequest = Schema.Struct({
  tabId: Uuid,
  ref: Schema.Unknown,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type AppStagingReadRequest = typeof AppStagingReadRequest.Type;
