import { Schema } from "effect";
import { Uuid } from "../workspace/contract.ts";
import { CapabilityIdSchema, type CapabilityId } from "./registry.ts";

export const ChannelNonce = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
export const WindowId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
export const FrameName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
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
  frameName: FrameName,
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
  agentTurnActive: Schema.optionalKey(Schema.Boolean),
});
export type InvokeAppCapabilityRequest = typeof InvokeAppCapabilityRequest.Type;

export type PendingLinkConfirmation = {
  readonly token: string;
  readonly url: string;
  readonly causeId: string | null;
};

export type InvokeAppCapabilityResult =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly denied?: boolean; readonly error: string }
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

export const SetAppAgentTurnRequest = Schema.Struct({
  tabId: Uuid,
  active: Schema.Boolean,
  causeId: Schema.optionalKey(CauseId),
  actor: Schema.optionalKey(CapabilityActor),
});
export type SetAppAgentTurnRequest = typeof SetAppAgentTurnRequest.Type;

export type AppCapabilityChangedEvent = {
  readonly tabId: string;
  readonly snapshot: AppCapabilitiesSnapshot;
};
