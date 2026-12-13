import type { SettingsView } from "../settings.ts";
import type { Tab } from "../workspace/contract.ts";
import type {
  CapabilityActor,
  CapabilityLogStatus,
  InvokeAppCapabilityRequest,
  InvokeAppCapabilityResult,
} from "./contract.ts";
import type { CapabilityId } from "./registry.ts";

export type AppSettingsSnapshot = SettingsView;

export type RegisteredAppFrame = {
  readonly tabId: string;
  readonly channel: string;
  readonly windowId: string;
  readonly frameName: string;
};

export type ActiveCapabilityRun = {
  readonly actor: CapabilityActor;
  readonly causeId: string;
};

export type CapabilityLogInput = {
  readonly tabId: string;
  readonly actor: string;
  readonly capability: string;
  readonly method: string;
  readonly args?: unknown;
  readonly durationMs: number;
  readonly status: CapabilityLogStatus;
  readonly detail?: string | null;
  readonly causeId?: string | null;
};

export type CapabilityReserveResult =
  | {
      readonly ok: true;
      readonly release?: () => void;
      readonly context?: unknown;
    }
  | {
      readonly ok: false;
      readonly denied?: boolean;
      readonly code?: string;
      readonly error: string;
      readonly log?: {
        readonly actor?: string;
        readonly args?: unknown;
        readonly detail?: string;
        readonly omitCauseId?: boolean;
      };
    };

export type CapabilityInvokeMeta = {
  readonly tab: Tab;
  readonly cardId: string;
  readonly frame: RegisteredAppFrame;
  readonly started: number;
  readonly actor: string;
  readonly causeId: string | null;
  readonly agentTurn: boolean;
  readonly reservationContext?: unknown;
};

export type CapabilityGrantChangeInput = {
  readonly tabId: string;
  readonly enabled: boolean;
  readonly config: unknown;
};

export type CapabilityProvider = {
  readonly id: CapabilityId;
  readonly actorMode?: "app-only" | "contextual";
  readonly checkGrantInProvider?: boolean;
  readonly parseConfig?: (raw: unknown) => Record<string, unknown>;
  readonly summarizeConfig?: (config: unknown) => Record<string, unknown>;
  readonly onGrantChanged?: (input: CapabilityGrantChangeInput) => Promise<void> | void;
  readonly validateFrame?: (tabId: string, windowId: string) => Promise<void> | void;
  readonly reserve?: (
    input: InvokeAppCapabilityRequest,
    frame: RegisteredAppFrame,
  ) => CapabilityReserveResult;
  readonly invoke?: (
    input: InvokeAppCapabilityRequest,
    meta: CapabilityInvokeMeta,
  ) => Promise<InvokeAppCapabilityResult>;
  readonly summarizeArgs?: (method: string, args: unknown) => unknown;
  readonly hostToolNames?: (grants: Readonly<Record<CapabilityId, boolean>>) => readonly string[];
  readonly activeRunForTab?: (tabId: string) => ActiveCapabilityRun | undefined;
  readonly stopForTab?: (tabId: string) => boolean;
  readonly onStopCause?: (tabId: string, causeId: string) => void;
  readonly onFrameRemoved?: (
    tabId: string,
    channel: string,
    windowId: string,
    options?: { readonly replaced?: boolean },
  ) => void;
  readonly onTabHidden?: (tabId: string) => void;
  readonly onTabRemoved?: (tabId: string) => void;
  readonly onSettingsChanged?: (settings: AppSettingsSnapshot) => void;
  readonly dispose?: () => void;
};

export function asPlainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function summarizeArgsForProvider(
  provider: CapabilityProvider | undefined,
  method: string,
  args: unknown,
): unknown {
  const normalized = asPlainObject(args);
  if (!provider?.summarizeArgs) return normalized;
  const summarized = provider.summarizeArgs(method, args);
  return asPlainObject(summarized);
}
