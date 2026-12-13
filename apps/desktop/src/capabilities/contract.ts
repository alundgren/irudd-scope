import { Schema } from "effect";
import { Uuid } from "../workspace/contract.ts";
import type { AiModelRole } from "./ai/config.ts";
import type {
  ExternalLinkConfirmationReason,
  ExternalLinkPolicy,
} from "./external-links-config.ts";
import type { AppGitHubWorkspaceChangedEvent } from "./github-workspace/types.ts";
import type {
  AppMigrationChangedEvent,
  AppMigrationStatus,
  DeleteCheckpointResult,
  MigrationApplyResult,
  MigrationDryRunResult,
  RestoreCheckpointResult,
  RevertMatchedCodeResult,
  StagingActionResult,
} from "./migrations/contract.ts";
import { CapabilityIdSchema, type CapabilityId } from "./registry.ts";
import { MAX_FILE_BYTES } from "./vfs/paths.ts";
import type {
  VfsApplyResult,
  VfsChangeEvent,
  VfsDeletedEntry,
  VfsReadResult,
  VfsRevision,
  VfsSnapshot,
} from "./vfs/types.ts";
import { MAX_WEBMCP_REPORTED_TOOLS } from "./webmcp-contract.ts";

export type { AppGitHubWorkspaceChangedEvent, ExternalLinkConfirmationReason, ExternalLinkPolicy };

export const APP_COMMAND_CHANNEL = "scope:app-command";
export const APP_EVENT_CHANNEL = "scope:app-event";
export const APP_CAPABILITY_INVOKE_CHANNEL = "scope:app-capability-invoke";

export const APP_FRAME_PREFIX = "scope-app-";

export function appFrameName(tabId: string, channel: string): string {
  return `${APP_FRAME_PREFIX}${tabId}-${channel}`;
}

export const ChannelNonce = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
export const WindowId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
export const CapabilityMethod = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
export const CauseId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));

export const CapabilityActor = Schema.String.check(
  Schema.isPattern(/^(person|app|cli|agent:[A-Za-z0-9._-]{1,40}|model:[A-Za-z0-9._-]{1,40})$/),
);
export type CapabilityActor = typeof CapabilityActor.Type;

export const CapabilityLogStatus = Schema.Literals(["ok", "denied", "error"]);
export type CapabilityLogStatus = typeof CapabilityLogStatus.Type;

export const AppCapabilityConfig = Schema.Record(Schema.String, Schema.Json);
export type AppCapabilityConfig = typeof AppCapabilityConfig.Type;

export type AppCapabilityGrantState = {
  readonly enabled: boolean;
  readonly config: Record<string, unknown>;
  readonly updatedAt: number | null;
};

export type AppCapabilitiesSnapshot = {
  readonly tabId: string;
  readonly grants: Record<CapabilityId, AppCapabilityGrantState>;
};

export type AppCapabilityLogEntry = {
  readonly id: number;
  readonly tabId: string;
  readonly createdAt: number;
  readonly actor: string;
  readonly capability: string;
  readonly method: string;
  readonly args: unknown;
  readonly durationMs: number;
  readonly status: CapabilityLogStatus;
  readonly detail: string | null;
  readonly causeId: string | null;
};

export const ReadAppCapabilitiesRequest = Schema.Struct({
  tabId: Uuid,
});
export type ReadAppCapabilitiesRequest = typeof ReadAppCapabilitiesRequest.Type;

export const SetAppCapabilityRequest = Schema.Struct({
  tabId: Uuid,
  capability: CapabilityIdSchema,
  enabled: Schema.Boolean,
  config: Schema.optionalKey(AppCapabilityConfig),
  cascade: Schema.optionalKey(Schema.Boolean),
});
export type SetAppCapabilityRequest = typeof SetAppCapabilityRequest.Type;

export type SetAppCapabilityResult =
  | {
      readonly ok: true;
      readonly snapshot: AppCapabilitiesSnapshot;
      readonly autoEnabled: CapabilityId[];
      readonly disabled: CapabilityId[];
    }
  | {
      readonly ok: false;
      readonly blockedBy: CapabilityId[];
      readonly error: string;
    };

export const ReadAppCapabilityLogRequest = Schema.Struct({
  tabId: Uuid,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
});
export type ReadAppCapabilityLogRequest = typeof ReadAppCapabilityLogRequest.Type;

export const RegisterAppFrameRequest = Schema.Struct({
  tabId: Uuid,
  channel: ChannelNonce,
  windowId: WindowId,
});
export type RegisterAppFrameRequest = typeof RegisterAppFrameRequest.Type;

export const UnregisterAppFrameRequest = Schema.Struct({
  tabId: Uuid,
  channel: ChannelNonce,
  windowId: Schema.optionalKey(WindowId),
});
export type UnregisterAppFrameRequest = typeof UnregisterAppFrameRequest.Type;

export const InvokeAppCapabilityRequest = Schema.Struct({
  tabId: Uuid,
  channel: ChannelNonce,
  capability: CapabilityIdSchema,
  method: CapabilityMethod,
  args: Schema.Unknown,
  causeId: Schema.optionalKey(CauseId),
});
export type InvokeAppCapabilityRequest = typeof InvokeAppCapabilityRequest.Type;

export type PendingLinkConfirmation = {
  readonly token: string;
  readonly url: string;
  readonly causeId: string | null;
  readonly reason: ExternalLinkConfirmationReason;
  readonly policy: ExternalLinkPolicy;
  readonly outsideAllowlist: boolean;
  readonly host: string;
};

export type InvokeAppCapabilityResult =
  | { readonly ok: true; readonly result: unknown }
  | {
      readonly ok: false;
      readonly denied?: boolean;
      readonly error: string;
      readonly code?: string;
      readonly path?: string;
    }
  | {
      readonly ok: false;
      readonly needsConfirmation: true;
      readonly confirmation: PendingLinkConfirmation;
    };

export const ConfirmAppCapabilityRequest = Schema.Struct({
  tabId: Uuid,
  token: ChannelNonce,
  allow: Schema.Boolean,
});
export type ConfirmAppCapabilityRequest = typeof ConfirmAppCapabilityRequest.Type;

export type AppAgentTurnUpdate = {
  readonly tabId: string;
  readonly active: boolean;
  readonly causeId?: string;
  readonly actor?: CapabilityActor;
};

export type AppCapabilityChangedEvent = {
  readonly tabId: string;
  readonly snapshot: AppCapabilitiesSnapshot;
};

export type AppVfsChangedEvent = {
  readonly tabId: string;
  readonly event: VfsChangeEvent;
};

export type AppVfsDeletedChangedEvent = {
  readonly tabId: string;
};

export const AppVfsTabRequest = Schema.Struct({
  tabId: Uuid,
});
export type AppVfsTabRequest = typeof AppVfsTabRequest.Type;

export const AppVfsReadRequest = Schema.Struct({
  tabId: Uuid,
  ref: Schema.Unknown,
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_FILE_BYTES })),
  ),
});
export type AppVfsReadRequest = typeof AppVfsReadRequest.Type;

export const AppVfsHistoryRequest = Schema.Struct({
  tabId: Uuid,
  ref: Schema.Unknown,
});
export type AppVfsHistoryRequest = typeof AppVfsHistoryRequest.Type;

export const AppVfsApplyRequest = Schema.Struct({
  tabId: Uuid,
  ops: Schema.Array(Schema.Unknown),
});
export type AppVfsApplyRequest = typeof AppVfsApplyRequest.Type;

export const AppVfsExportRequest = Schema.Struct({
  tabId: Uuid,
  ref: Schema.Unknown,
});
export type AppVfsExportRequest = typeof AppVfsExportRequest.Type;

export type AppVfsPersonResult<T> =
  | { readonly ok: true; readonly result: T }
  | {
      readonly ok: false;
      readonly denied?: boolean;
      readonly error: string;
      readonly code?: string;
      readonly path?: string;
    };

export type AppVfsExportResult =
  | { readonly ok: true; readonly exported: boolean }
  | {
      readonly ok: false;
      readonly denied?: boolean;
      readonly error: string;
      readonly code?: string;
      readonly path?: string;
    };

export const ReportAppWebMcpToolsRequest = Schema.Struct({
  tabId: Uuid,
  channel: ChannelNonce,
  uiTools: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(MAX_WEBMCP_REPORTED_TOOLS)),
  appTools: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(MAX_WEBMCP_REPORTED_TOOLS)),
});
export type ReportAppWebMcpToolsRequest = typeof ReportAppWebMcpToolsRequest.Type;

export const AppLiveDriveResultRequest = Schema.Struct({
  tabId: Uuid,
  driveId: ChannelNonce,
  channel: ChannelNonce,
  ok: Schema.Boolean,
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
});
export type AppLiveDriveResultRequest = typeof AppLiveDriveResultRequest.Type;

export const AppLiveDriveConfirmStateRequest = Schema.Struct({
  tabId: Uuid,
  driveId: ChannelNonce,
  channel: ChannelNonce,
  pending: Schema.Boolean,
});
export type AppLiveDriveConfirmStateRequest = typeof AppLiveDriveConfirmStateRequest.Type;

export const AppDriveTabRequest = Schema.Struct({
  tabId: Uuid,
});
export type AppDriveTabRequest = typeof AppDriveTabRequest.Type;

export type AppLiveDriveAction = "snapshot" | "query" | "act" | "navigate" | "call_tool";

export type AppDriveActiveState = {
  readonly driveId: string;
  readonly actor: string;
  readonly action: AppLiveDriveAction;
  readonly tool: string;
  readonly windowId: string;
  readonly causeId: string;
  readonly startedAt: number;
};

export type AppDriveStateEvent = {
  readonly tabId: string;
  readonly active: AppDriveActiveState | null;
};

export type AppDriveCommandEvent = {
  readonly tabId: string;
  readonly driveId: string;
  readonly channel: string;
  readonly windowId: string;
  readonly causeId: string;
  readonly action: AppLiveDriveAction;
  readonly screen?: string;
  readonly steps?: readonly unknown[];
  readonly query?: Record<string, unknown>;
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
};

export type AppDriveAbortEvent = {
  readonly tabId: string;
  readonly driveId: string;
  readonly channel: string;
  readonly windowId: string;
};

export type AppLiveDriveTraceStatus = "running" | "ok" | "denied" | "error" | "stopped";

export type AppLiveDriveTraceEntry = {
  readonly driveId: string;
  readonly tabId: string;
  readonly timestamp: number;
  readonly actor: string;
  readonly action: AppLiveDriveAction;
  readonly tool: string;
  readonly summary: string;
  readonly windowId: string;
  readonly status: AppLiveDriveTraceStatus;
  readonly causeId: string;
  readonly durationMs?: number;
  readonly detail?: string;
};

export type PendingDriveConfirmation = {
  readonly id: string;
  readonly driveId: string;
  readonly windowId: string;
  readonly channel: string;
  readonly causeId: string | null;
  readonly confirm: string;
  readonly ref: string;
  readonly component: string;
  readonly label?: string;
  readonly action: string;
};

export const AbortAppAiRunRequest = Schema.Struct({
  tabId: Uuid,
  channel: ChannelNonce,
  runId: ChannelNonce,
});
export type AbortAppAiRunRequest = typeof AbortAppAiRunRequest.Type;

export const SetAppTabActiveRequest = Schema.Struct({
  tabId: Uuid,
  active: Schema.Boolean,
});
export type SetAppTabActiveRequest = typeof SetAppTabActiveRequest.Type;

export type AppAiUsage = {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
};

export type AppAiToolCallSummary = {
  readonly step: number;
  readonly callId: string;
  readonly tool: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly error?: string;
};

export type AppAiRunResult = {
  readonly runId: string;
  readonly causeId: string;
  readonly role: AiModelRole;
  readonly model: string;
  readonly text: string;
  readonly steps: number;
  readonly usage: AppAiUsage;
  readonly toolCalls: readonly AppAiToolCallSummary[];
  readonly preview?: true;
};

export type AppAiStreamEvent =
  | {
      readonly type: "start";
      readonly runId: string;
      readonly causeId: string;
      readonly model: string;
      readonly role: AiModelRole;
    }
  | {
      readonly type: "delta";
      readonly runId: string;
      readonly step: number;
      readonly text: string;
    }
  | {
      readonly type: "tool_call";
      readonly runId: string;
      readonly step: number;
      readonly callId: string;
      readonly tool: string;
      readonly args: Record<string, unknown>;
    }
  | {
      readonly type: "tool_result";
      readonly runId: string;
      readonly step: number;
      readonly callId: string;
      readonly tool: string;
      readonly ok: boolean;
      readonly preview?: string;
      readonly error?: string;
    }
  | {
      readonly type: "done";
      readonly runId: string;
      readonly result: AppAiRunResult;
    }
  | {
      readonly type: "error";
      readonly runId: string;
      readonly error: string;
      readonly code?: string;
    };

export type AppAiEventEnvelope = {
  readonly tabId: string;
  readonly channel: string;
  readonly runId: string;
  readonly event: AppAiStreamEvent;
};

const CheckpointId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const AppCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("capabilities-read"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("capabilities-set"),
    tabId: Uuid,
    capability: CapabilityIdSchema,
    enabled: Schema.Boolean,
    config: Schema.optionalKey(AppCapabilityConfig),
    cascade: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("capability-log"),
    tabId: Uuid,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
  }),
  Schema.Struct({
    action: Schema.Literal("capability-confirm"),
    tabId: Uuid,
    token: ChannelNonce,
    allow: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("register-frame"),
    tabId: Uuid,
    channel: ChannelNonce,
    windowId: WindowId,
  }),
  Schema.Struct({
    action: Schema.Literal("unregister-frame"),
    tabId: Uuid,
    channel: ChannelNonce,
    windowId: Schema.optionalKey(WindowId),
  }),
  Schema.Struct({
    action: Schema.Literal("set-active-tab"),
    tabId: Uuid,
    active: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("vfs-snapshot"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("vfs-recent-deletes"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("vfs-read"),
    tabId: Uuid,
    ref: Schema.Unknown,
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_FILE_BYTES })),
    ),
  }),
  Schema.Struct({
    action: Schema.Literal("vfs-history"),
    tabId: Uuid,
    ref: Schema.Unknown,
  }),
  Schema.Struct({
    action: Schema.Literal("vfs-apply"),
    tabId: Uuid,
    ops: Schema.Array(Schema.Unknown),
  }),
  Schema.Struct({
    action: Schema.Literal("vfs-export"),
    tabId: Uuid,
    ref: Schema.Unknown,
  }),
  Schema.Struct({
    action: Schema.Literal("migration-status"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("migration-run"),
    tabId: Uuid,
    dryRun: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("migration-restore-checkpoint"),
    tabId: Uuid,
    checkpointId: CheckpointId,
  }),
  Schema.Struct({
    action: Schema.Literal("migration-delete-checkpoint"),
    tabId: Uuid,
    checkpointId: CheckpointId,
  }),
  Schema.Struct({
    action: Schema.Literal("migration-revert-code"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("migration-staging-start"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("migration-staging-read"),
    tabId: Uuid,
    ref: Schema.Unknown,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({
    action: Schema.Literal("migration-staging-apply"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("migration-staging-discard"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("webmcp-tools"),
    tabId: Uuid,
    channel: ChannelNonce,
    uiTools: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(MAX_WEBMCP_REPORTED_TOOLS)),
    appTools: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(MAX_WEBMCP_REPORTED_TOOLS)),
  }),
  Schema.Struct({
    action: Schema.Literal("drive-result"),
    tabId: Uuid,
    driveId: ChannelNonce,
    channel: ChannelNonce,
    ok: Schema.Boolean,
    result: Schema.optionalKey(Schema.Unknown),
    error: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
  }),
  Schema.Struct({
    action: Schema.Literal("drive-confirm-state"),
    tabId: Uuid,
    driveId: ChannelNonce,
    channel: ChannelNonce,
    pending: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("drive-stop"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("drive-trace-read"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("drive-trace-clear"),
    tabId: Uuid,
  }),
  Schema.Struct({
    action: Schema.Literal("ai-abort"),
    tabId: Uuid,
    channel: ChannelNonce,
    runId: ChannelNonce,
  }),
]);
export type AppCommand = typeof AppCommand.Type;

export type AppCommandResultMap = {
  readonly "capabilities-read": AppCapabilitiesSnapshot;
  readonly "capabilities-set": SetAppCapabilityResult;
  readonly "capability-log": AppCapabilityLogEntry[];
  readonly "capability-confirm": InvokeAppCapabilityResult;
  readonly "register-frame": void;
  readonly "unregister-frame": void;
  readonly "set-active-tab": void;
  readonly "vfs-snapshot": AppVfsPersonResult<VfsSnapshot>;
  readonly "vfs-recent-deletes": AppVfsPersonResult<VfsDeletedEntry[]>;
  readonly "vfs-read": AppVfsPersonResult<VfsReadResult>;
  readonly "vfs-history": AppVfsPersonResult<VfsRevision[]>;
  readonly "vfs-apply": AppVfsPersonResult<VfsApplyResult>;
  readonly "vfs-export": AppVfsExportResult;
  readonly "migration-status": AppMigrationStatus;
  readonly "migration-run": MigrationDryRunResult | MigrationApplyResult;
  readonly "migration-restore-checkpoint": RestoreCheckpointResult;
  readonly "migration-delete-checkpoint": DeleteCheckpointResult;
  readonly "migration-revert-code": RevertMatchedCodeResult;
  readonly "migration-staging-start": StagingActionResult;
  readonly "migration-staging-read": AppVfsPersonResult<VfsReadResult>;
  readonly "migration-staging-apply": StagingActionResult;
  readonly "migration-staging-discard": StagingActionResult;
  readonly "webmcp-tools": void;
  readonly "drive-result": void;
  readonly "drive-confirm-state": void;
  readonly "drive-stop": boolean;
  readonly "drive-trace-read": AppLiveDriveTraceEntry[];
  readonly "drive-trace-clear": void;
  readonly "ai-abort": boolean;
};

export type AppEvent =
  | ({ readonly type: "capabilities-changed" } & AppCapabilityChangedEvent)
  | { readonly type: "capability-log-entry"; readonly entry: AppCapabilityLogEntry }
  | ({ readonly type: "vfs-changed" } & AppVfsChangedEvent)
  | ({ readonly type: "vfs-deleted-changed" } & AppVfsDeletedChangedEvent)
  | ({ readonly type: "github-workspace-changed" } & AppGitHubWorkspaceChangedEvent)
  | ({ readonly type: "migration-changed" } & AppMigrationChangedEvent)
  | ({ readonly type: "drive-command" } & AppDriveCommandEvent)
  | ({ readonly type: "drive-abort" } & AppDriveAbortEvent)
  | ({ readonly type: "drive-state" } & AppDriveStateEvent)
  | { readonly type: "drive-trace"; readonly entry: AppLiveDriveTraceEntry }
  | ({ readonly type: "ai-stream" } & AppAiEventEnvelope);
