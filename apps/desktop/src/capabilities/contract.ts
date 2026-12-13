import { Schema } from "effect";
import { Uuid } from "../workspace/contract.ts";
import type { AppGitHubWorkspaceChangedEvent } from "./github-workspace/types.ts";
import { CapabilityIdSchema, type CapabilityId } from "./registry.ts";
import { MAX_FILE_BYTES } from "./vfs/paths.ts";
import type { VfsChangeEvent } from "./vfs/types.ts";

export type { AppGitHubWorkspaceChangedEvent };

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
