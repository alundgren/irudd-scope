import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dialog, shell, type BrowserWindow } from "electron";
import { Schema } from "effect";
import { ScopeError, decode } from "@irudd-scope/protocol";
import type { AppsCommand, AppsReply, AppSummary } from "@irudd-scope/protocol/apps";
import {
  MAX_WORKSPACE_DETAIL_IDS,
  WorkspaceCommitPair,
  WorkspaceNodeId,
} from "@irudd-scope/protocol/github-workspace";
import { APP_TAB_TYPE } from "../canvas-records/contract.ts";
import type { DesktopStore } from "../desktop-store.ts";
import { sanitizeUrlForLog } from "../library/app-capability-store.ts";
import type { ArtifactStore } from "../library/store.ts";
import { prototypeParts } from "../prototype/assemble.ts";
import { checkAppApiCompatibility } from "../prototype/contract.ts";
import type { SettingsView } from "../settings.ts";
import type { Tab, Workspace } from "../workspace/contract.ts";
import {
  DEFAULT_APP_MODEL_ROLES,
  DEFAULT_GLOBAL_DAILY_CAP_USD,
  parseAppAiCapabilityConfig,
  readAppAiCapabilityConfig,
} from "./ai/config.ts";
import type { OpenRouterAiClient } from "./ai/openrouter.ts";
import { AppAiRunner, INTERRUPTED_DETAIL } from "./ai/runner.ts";
import {
  APP_FRAME_PREFIX,
  appFrameName,
  type AbortAppAiRunRequest,
  type AppAgentTurnUpdate,
  type AppCapabilitiesSnapshot,
  type AppCapabilityLogEntry,
  type AppLiveDriveConfirmStateRequest,
  type AppLiveDriveResultRequest,
  type AppLiveDriveTraceEntry,
  type AppVfsApplyRequest,
  type AppVfsExportRequest,
  type AppVfsExportResult,
  type AppVfsHistoryRequest,
  type AppVfsPersonResult,
  type AppVfsReadRequest,
  type CapabilityLogStatus,
  type ConfirmAppCapabilityRequest,
  type InvokeAppCapabilityRequest,
  type InvokeAppCapabilityResult,
  type RegisterAppFrameRequest,
  type ReportAppWebMcpToolsRequest,
  type SetAppCapabilityRequest,
  type SetAppCapabilityResult,
  type UnregisterAppFrameRequest,
} from "./contract.ts";
import {
  LiveDriveCoordinator,
  LiveDriveError,
  type LiveDriveExecuteInput,
  type LiveDriveExecuteResult,
} from "./live-drive.ts";
import { executeAppVfsOperation } from "./vfs/agent-tools.ts";
import {
  createBurstRateLimiter,
  createDirectChildFrameTracker,
  createFrameNavigationWatcher,
  evaluateExternalLinkPolicy,
  parseExternalLinksConfig,
  readExternalLinksConfig,
  validateExternalUrl,
  type BurstRateLimiter,
  type DirectChildFrameTracker,
  type ExternalLinkConfirmationReason,
  type ExternalLinkPolicy,
} from "./external-links.ts";
import {
  parseAppGitHubWorkspaceConfig,
  readAppGitHubWorkspaceConfig,
} from "./github-workspace/config.ts";
import type { GitHubWorkspaceSync } from "./github-workspace/sync.ts";
import { toAppGitHubWorkspaceSnapshot } from "./github-workspace/types.ts";
import { CAPABILITIES } from "./registry.ts";
import { FileError, MAX_VFS_BATCH_BYTES } from "./vfs/paths.ts";
import type {
  VfsApplyResult,
  VfsDeletedEntry,
  VfsOp,
  VfsReadResult,
  VfsRef,
  VfsRevision,
  VfsSnapshot,
} from "./vfs/types.ts";
import { appWindowRequest, MAX_FLOATING_WINDOWS, windowJSON } from "./window-content.ts";

const MAX_VFS_BATCH_OPS = 200;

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

function parseVfsBytes(value: unknown, path = ""): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new FileError("InvalidOperation", path, "Expected binary Uint8Array payload.");
}

function parseOptionalIfVersion(value: unknown, path: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  throw new FileError(
    "InvalidOperation",
    path,
    "ifVersion must be null or a non-negative integer.",
  );
}

function parseAppVfsOp(raw: unknown): VfsOp {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FileError("InvalidOperation", "", "Each VFS operation must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.op) {
    case "mkdir":
      if (typeof obj.path !== "string") {
        throw new FileError("InvalidPath", "", "mkdir requires a path string.");
      }
      return { op: "mkdir", path: obj.path, parents: Boolean(obj.parents) };
    case "write": {
      const ref = parseVfsRef(obj.ref);
      const refLabel = typeof ref === "string" ? ref : "path" in ref ? ref.path : `#${ref.id}`;
      const bytes = parseVfsBytes(obj.bytes, refLabel);
      const ifVersion = parseOptionalIfVersion(obj.ifVersion, refLabel);
      return {
        op: "write",
        ref,
        bytes,
        ...(ifVersion !== undefined ? { ifVersion } : {}),
        parents: Boolean(obj.parents),
      };
    }
    case "rename":
      if (typeof obj.name !== "string") {
        throw new FileError("InvalidPath", "", "rename requires a name string.");
      }
      return { op: "rename", ref: parseVfsRef(obj.ref), name: obj.name };
    case "move":
      if (typeof obj.to !== "string") {
        throw new FileError("InvalidPath", "", "move requires a destination path string.");
      }
      return {
        op: "move",
        ref: parseVfsRef(obj.ref),
        to: obj.to,
        overwrite: Boolean(obj.overwrite),
        parents: Boolean(obj.parents),
      };
    case "copy":
      if (typeof obj.to !== "string") {
        throw new FileError("InvalidPath", "", "copy requires a destination path string.");
      }
      return {
        op: "copy",
        ref: parseVfsRef(obj.ref),
        to: obj.to,
        overwrite: Boolean(obj.overwrite),
        parents: Boolean(obj.parents),
      };
    case "remove": {
      const ref = parseVfsRef(obj.ref);
      const refLabel = typeof ref === "string" ? ref : "path" in ref ? ref.path : `#${ref.id}`;
      const ifVersion =
        obj.ifVersion === undefined
          ? undefined
          : typeof obj.ifVersion === "number" &&
              Number.isInteger(obj.ifVersion) &&
              obj.ifVersion >= 0
            ? obj.ifVersion
            : (() => {
                throw new FileError(
                  "InvalidOperation",
                  refLabel,
                  "ifVersion must be a non-negative integer.",
                );
              })();
      return {
        op: "remove",
        ref,
        recursive: Boolean(obj.recursive),
        ...(ifVersion !== undefined ? { ifVersion } : {}),
      };
    }
    case "restore":
      throw new FileError("InvalidOperation", "/", "Only a person can restore deleted files.");
    default:
      throw new FileError("InvalidOperation", "", `Unknown VFS operation: ${String(obj.op)}.`);
  }
}

function parsePersonVfsOp(raw: unknown): VfsOp {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.op === "restore") {
      if (typeof obj.id !== "number" || !Number.isInteger(obj.id) || obj.id < 1) {
        throw new FileError("InvalidOperation", "/", "restore requires a positive integer id.");
      }
      return { op: "restore", id: obj.id };
    }
  }
  return parseAppVfsOp(raw);
}

function summarizePersonVfsOpsForLog(ops: readonly VfsOp[]): { method: string; args: unknown } {
  if (ops.length === 1) {
    const single = ops[0]!;
    if (single.op === "write") {
      return {
        method: "write",
        args: {
          ref: single.ref,
          byteLength: single.bytes.byteLength,
          ...(single.ifVersion !== undefined ? { ifVersion: single.ifVersion } : {}),
          ...(single.parents ? { parents: true } : {}),
        },
      };
    }
    const { op, ...rest } = single;
    return { method: op, args: rest };
  }
  return {
    method: "apply",
    args: {
      opCount: ops.length,
      ops: ops.slice(0, 10).map((item) => item.op),
    },
  };
}

function summarizeVfsArgsForLog(method: string, args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const obj = args as Record<string, unknown>;
  if (method === "write") {
    const bytes = obj.bytes;
    const byteLength = ArrayBuffer.isView(bytes)
      ? bytes.byteLength
      : bytes instanceof ArrayBuffer
        ? bytes.byteLength
        : 0;
    return {
      ref: obj.ref,
      byteLength,
      ...(obj.ifVersion !== undefined ? { ifVersion: obj.ifVersion } : {}),
      ...(obj.parents ? { parents: true } : {}),
    };
  }
  if (method === "apply" && Array.isArray(obj.ops)) {
    return {
      opCount: obj.ops.length,
      ops: obj.ops.slice(0, 10).map((entry) => {
        if (!entry || typeof entry !== "object") return "invalid";
        const item = entry as Record<string, unknown>;
        return item.op;
      }),
    };
  }
  return args;
}

function summarizeGitHubWorkspaceArgsForLog(method: string, args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const obj = args as Record<string, unknown>;
  if (method === "prDetail") {
    const captured =
      obj.captured && typeof obj.captured === "object" && !Array.isArray(obj.captured)
        ? (obj.captured as Record<string, unknown>)
        : null;
    return {
      nodeId: typeof obj.nodeId === "string" ? obj.nodeId : undefined,
      ...(typeof captured?.headOid === "string" ? { headOid: captured.headOid.slice(0, 12) } : {}),
    };
  }
  if (method === "loadPrDetails") {
    const nodeIds = Array.isArray(obj.nodeIds)
      ? obj.nodeIds.filter((entry): entry is string => typeof entry === "string")
      : [];
    return { count: nodeIds.length, nodeIds: nodeIds.slice(0, 10) };
  }
  if (method === "issueDetail") {
    return { nodeId: typeof obj.nodeId === "string" ? obj.nodeId : undefined };
  }
  return {};
}

export const GITHUB_SYNC_COOLDOWN_MS = 30_000;
const EXTERNAL_LINK_BURST_MAX = 5;
const EXTERNAL_LINK_BURST_WINDOW_MS = 10_000;
const FAILURE_LOG_BURST_MAX = 20;
const FAILURE_LOG_BURST_WINDOW_MS = 60_000;
const OK_LOG_BURST_MAX = 30;
const OK_LOG_BURST_WINDOW_MS = 60_000;
const CONFIRMATION_TTL_MS = 300_000;
const APP_FRAME_TAB_RE =
  /^scope-app-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/i;

const AppTabCardState = Schema.Struct({
  version: Schema.Literal(1),
  data: Schema.Struct({
    cardId: Schema.String,
    mode: Schema.optionalKey(Schema.Literals(["edit", "use"])),
  }),
});

type RegisteredAppFrame = {
  readonly tabId: string;
  readonly channel: string;
  readonly windowId: string;
  readonly frameName: string;
};

type ActiveAgentTurn = {
  readonly causeId: string | null;
  readonly actor: string;
};

type StoredConfirmation = {
  readonly tabId: string;
  readonly channel: string;
  readonly url: string;
  readonly causeId: string | null;
  readonly reason: ExternalLinkConfirmationReason;
  readonly policy: ExternalLinkPolicy;
  readonly outsideAllowlist: boolean;
  readonly host: string;
  readonly createdAt: number;
};

export type AppCapabilitiesServiceDeps = {
  readonly window: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly store?: DesktopStore;
  readonly workspace: () => Promise<Workspace>;
  readonly githubWorkspaceSync?: GitHubWorkspaceSync;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly openRouter?: OpenRouterAiClient;
  readonly now?: () => number;
  readonly githubSyncCooldownMs?: number;
  readonly aiToolTimeoutMs?: number;
  readonly liveDriveTimeoutMs?: number;
};

const DEFAULT_FALLBACK_SETTINGS: SettingsView = {
  voiceGenerationEnabled: false,
  appModelsEnabled: false,
  appModelRoles: { ...DEFAULT_APP_MODEL_ROLES },
  appModelsDailyCapUsd: DEFAULT_GLOBAL_DAILY_CAP_USD,
  cardChatEnabled: false,
  cardChatProgram: null,
  hasApiKey: false,
  keyStorage: "session",
};

export class AppCapabilitiesService {
  private readonly frames = new Map<number, RegisteredAppFrame>();
  private readonly openWindows = new Map<string, Set<string>>();
  private readonly agentTurns = new Map<string, ActiveAgentTurn>();
  private readonly confirmations = new Map<string, StoredConfirmation>();
  private activeTabId: string | null = null;
  private readonly linkLimiter = createBurstRateLimiter({
    maxBurst: EXTERNAL_LINK_BURST_MAX,
    windowMs: EXTERNAL_LINK_BURST_WINDOW_MS,
  });
  private readonly failureLogLimiter = createBurstRateLimiter({
    maxBurst: FAILURE_LOG_BURST_MAX,
    windowMs: FAILURE_LOG_BURST_WINDOW_MS,
  });
  private readonly okLogLimiter = createBurstRateLimiter({
    maxBurst: OK_LOG_BURST_MAX,
    windowMs: OK_LOG_BURST_WINDOW_MS,
  });
  private readonly now: () => number;
  private readonly githubSyncCooldownMs: number;
  private readonly githubSyncLimiter: BurstRateLimiter;
  private readonly frameTracker: DirectChildFrameTracker;
  private readonly navWatcher: { dispose: () => void };
  private readonly stopVfsWatch: () => void;
  private readonly stopVfsDeletedWatch: () => void;
  private readonly stopLogWatch: () => void;
  private readonly stopGitHubWorkspaceWatch: () => void;
  private readonly stopSettingsWatch: () => void;
  private readonly openUrl: (url: string) => Promise<void>;
  private readonly liveDrive: LiveDriveCoordinator;
  private readonly aiRunner: AppAiRunner;

  constructor(private readonly deps: AppCapabilitiesServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.githubSyncCooldownMs = deps.githubSyncCooldownMs ?? GITHUB_SYNC_COOLDOWN_MS;
    this.githubSyncLimiter = createBurstRateLimiter({
      maxBurst: 1,
      windowMs: this.githubSyncCooldownMs,
    });
    this.openUrl = deps.openExternal ?? ((url) => shell.openExternal(url));
    this.frameTracker = createDirectChildFrameTracker(deps.window, APP_FRAME_PREFIX);
    this.navWatcher = createFrameNavigationWatcher(deps.window, this.frames, {
      mode: "block-all",
      trackedFrames: this.frameTracker,
      onBlockedNavigation: (registered, rawUrl) => {
        this.logBlockedNavigation(registered.tabId, rawUrl);
      },
      onBlockedUnregistered: (frameName, rawUrl) => {
        const tabId = APP_FRAME_TAB_RE.exec(frameName)?.[1];
        if (tabId) this.logBlockedNavigation(tabId, rawUrl);
      },
    });
    this.stopVfsWatch = deps.artifacts.appVfs.onAnyChange((tabId, event) => {
      if (this.deps.window.isDestroyed()) return;
      this.deps.window.webContents.send("scope:app-vfs-changed", { tabId, event });
    });
    this.stopVfsDeletedWatch = deps.artifacts.appVfs.onAnyDeleted((tabId) => {
      if (this.deps.window.isDestroyed()) return;
      this.deps.window.webContents.send("scope:app-vfs-deleted-changed", { tabId });
    });
    this.stopLogWatch = deps.artifacts.appCapabilities.onLog((entry) => {
      if (this.deps.window.isDestroyed()) return;
      this.deps.window.webContents.send("scope:app-capability-log-entry", entry);
    });
    this.stopGitHubWorkspaceWatch = deps.artifacts.githubWorkspaces.onTabChange(
      (tabId, tabSnapshot) => {
        if (this.deps.window.isDestroyed()) return;
        if (!this.hasRegisteredTabFrame(tabId)) return;
        void this.deps.artifacts.appCapabilities
          .isEnabled(tabId, "github-workspace")
          .then((enabled) => {
            if (!enabled || this.deps.window.isDestroyed() || !this.hasRegisteredTabFrame(tabId)) {
              return;
            }
            this.deps.window.webContents.send("scope:app-github-workspace-changed", {
              tabId,
              snapshot: toAppGitHubWorkspaceSnapshot(tabSnapshot),
            });
          })
          .catch(() => {});
      },
    );
    this.liveDrive = new LiveDriveCoordinator({
      findFrame: (tabId, windowId) => this.findRegisteredFrameByWindow(tabId, windowId),
      sendCommand: (event) => {
        if (!this.deps.window.isDestroyed()) {
          this.deps.window.webContents.send("scope:app-drive-command", event);
        }
      },
      sendAbort: (event) => {
        if (!this.deps.window.isDestroyed()) {
          this.deps.window.webContents.send("scope:app-drive-abort", event);
        }
      },
      sendState: (event) => {
        if (!this.deps.window.isDestroyed()) {
          this.deps.window.webContents.send("scope:app-drive-state", event);
        }
      },
      sendTrace: (entry) => {
        if (!this.deps.window.isDestroyed()) {
          this.deps.window.webContents.send("scope:app-drive-trace", entry);
        }
      },
      onStopCause: (tabId, causeId) => {
        for (const [token, confirmation] of this.confirmations) {
          if (confirmation.tabId === tabId && confirmation.causeId === causeId) {
            this.confirmations.delete(token);
          }
        }
      },
      recordLog: (entry) => this.recordLog(entry),
      ...(deps.liveDriveTimeoutMs !== undefined ? { timeoutMs: deps.liveDriveTimeoutMs } : {}),
    });
    this.aiRunner = new AppAiRunner({
      artifacts: deps.artifacts,
      readSettings: () => deps.store?.settings() ?? DEFAULT_FALLBACK_SETTINGS,
      getApiKey: async () => (deps.store ? deps.store.secret("apiKey") : undefined),
      readDailySpend: async (tabId, dayUtc) =>
        deps.store ? deps.store.readAppAiDailySpend(tabId, dayUtc) : { globalUsd: 0, appUsd: 0 },
      recordSpend: async (entry) => {
        if (deps.store) await deps.store.recordAppAiSpend(entry);
      },
      isActiveTab: (tabId) => this.activeTabId === tabId,
      checkVfsAccess: (tabId) => this.checkVfsCompatibilityForTab(tabId),
      listWindowWebMcpTools: (tabId, windowId) =>
        this.liveDrive.listToolsForTab(tabId, [windowId])[0],
      executeWebMcpTool: (driveInput) => this.driveApp(driveInput),
      sendStreamEvent: (payload) => {
        if (!this.deps.window.isDestroyed()) {
          this.deps.window.webContents.send("scope:app-ai-event", payload);
        }
      },
      recordLog: (entry) => {
        const steps =
          entry.args && typeof entry.args === "object" && !Array.isArray(entry.args)
            ? (entry.args as { steps?: unknown }).steps
            : 0;
        if (typeof steps === "number" && steps > 0) {
          return this.deps.artifacts.appCapabilities.recordLog(entry);
        }
        return this.recordLog(entry);
      },
      ...(deps.openRouter ? { openRouter: deps.openRouter } : {}),
      now: this.now,
      ...(deps.aiToolTimeoutMs !== undefined ? { toolTimeoutMs: deps.aiToolTimeoutMs } : {}),
    });
    this.stopSettingsWatch =
      deps.store?.onSettingsChanged((nextSettings) => {
        if (!nextSettings.appModelsEnabled) {
          this.aiRunner.abortAll(`App AI models turned off (${INTERRUPTED_DETAIL}).`, "denied");
        } else if (nextSettings.hasApiKey === false) {
          this.aiRunner.abortAll(`OpenRouter API key removed (${INTERRUPTED_DETAIL}).`, "error");
        }
      }) ?? (() => {});
  }

  private findRegisteredFrameByWindow(
    tabId: string,
    windowId: string,
  ): RegisteredAppFrame | undefined {
    for (const frame of this.frames.values()) {
      if (frame.tabId === tabId && frame.windowId === windowId) return frame;
    }
    return undefined;
  }

  private mountedWindowsForTab(tabId: string): string[] {
    const windows = new Set<string>();
    for (const frame of this.frames.values()) {
      if (frame.tabId === tabId) windows.add(frame.windowId);
    }
    return [...windows];
  }

  private hasRegisteredTabFrame(tabId: string): boolean {
    for (const frame of this.frames.values()) {
      if (frame.tabId === tabId) return true;
    }
    return false;
  }

  private logBlockedNavigation(tabId: string, rawUrl: string): void {
    const turn = this.agentTurns.get(tabId);
    const activeAi = this.aiRunner.activeForTab(tabId);
    void this.recordLog({
      tabId,
      actor: turn?.actor ?? activeAi?.actor ?? "app",
      capability: "external-links",
      method: "navigate",
      args: { url: sanitizeUrlForLog(rawUrl) },
      durationMs: 0,
      status: "denied",
      detail: "Blocked unintercepted frame navigation.",
      causeId: turn?.causeId ?? activeAi?.causeId ?? null,
    }).catch(() => {});
  }

  private async recordLog(entry: {
    tabId: string;
    actor: string;
    capability: string;
    method: string;
    args?: unknown;
    durationMs: number;
    status: CapabilityLogStatus;
    detail?: string | null;
    causeId?: string | null;
  }): Promise<void> {
    if (entry.actor !== "person") {
      if (entry.status === "denied" || entry.status === "error") {
        if (!this.failureLogLimiter.allow(entry.tabId)) return;
      } else if (!this.okLogLimiter.allow(`${entry.tabId}:${entry.capability}`)) {
        return;
      }
    }
    await this.deps.artifacts.appCapabilities.recordLog(entry);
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

  private findRegisteredFrame(tabId: string, channel: string): RegisteredAppFrame | undefined {
    for (const frame of this.frames.values()) {
      if (frame.tabId === tabId && frame.channel === channel) return frame;
    }
    return undefined;
  }

  private windowSet(tabId: string): Set<string> {
    let set = this.openWindows.get(tabId);
    if (!set) {
      set = new Set();
      this.openWindows.set(tabId, set);
    }
    return set;
  }

  async readGrants(tabId: string): Promise<AppCapabilitiesSnapshot> {
    await this.requireAppTab(tabId);
    return this.deps.artifacts.appCapabilities.readGrants(tabId);
  }

  async setGrant(input: SetAppCapabilityRequest): Promise<SetAppCapabilityResult> {
    const started = Date.now();
    await this.requireAppTab(input.tabId);
    const normalizedConfig =
      input.capability === "github-workspace" && input.config !== undefined
        ? (parseAppGitHubWorkspaceConfig(input.config) as Record<string, unknown>)
        : input.capability === "ai" && input.config !== undefined
          ? (parseAppAiCapabilityConfig(input.config) as Record<string, unknown>)
          : input.capability === "external-links" && input.config !== undefined
            ? (parseExternalLinksConfig(input.config) as Record<string, unknown>)
            : input.config;
    const result = await this.deps.artifacts.appCapabilities.setGrant({
      tabId: input.tabId,
      capability: input.capability,
      enabled: input.enabled,
      ...(normalizedConfig !== undefined ? { config: normalizedConfig } : {}),
      ...(input.cascade !== undefined ? { cascade: input.cascade } : {}),
    });
    if (result.ok) {
      if (!result.snapshot.grants.windows.enabled) {
        this.clearFloatingWindows(input.tabId);
      }
      if (!result.snapshot.grants.ai.enabled) {
        this.aiRunner.abortForTab(
          input.tabId,
          `Capability "ai" was revoked (${INTERRUPTED_DETAIL}).`,
          "denied",
        );
        this.aiRunner.clearWebSearchCacheForTab(input.tabId);
      } else if (!result.snapshot.grants["web-search"].enabled) {
        this.aiRunner.clearWebSearchCacheForTab(input.tabId);
      }
      const ghGrant = result.snapshot.grants["github-workspace"];
      const ghConfig = readAppGitHubWorkspaceConfig(ghGrant.config);
      if (ghGrant.enabled) {
        if (input.capability === "github-workspace") {
          this.githubSyncLimiter.clear(input.tabId);
          await this.deps.artifacts.githubWorkspaces.configureTab(input.tabId, {
            repository: ghConfig.repository ?? null,
            board: ghConfig.board ?? null,
          });
          await this.deps.githubWorkspaceSync?.reconcile().catch(() => {});
          if (ghConfig.repository && this.hasRegisteredTabFrame(input.tabId)) {
            void this.deps.githubWorkspaceSync
              ?.interest({ tabId: input.tabId, active: true, refresh: true })
              .catch(() => {});
          }
        }
      } else if (
        input.capability === "github-workspace" ||
        result.disabled.includes("github-workspace")
      ) {
        this.githubSyncLimiter.clear(input.tabId);
        this.deps.githubWorkspaceSync?.cancelTabs([input.tabId]);
      }
      const logArgs: Record<string, unknown> = {
        enabled: input.enabled,
        cascade: Boolean(input.cascade),
      };
      if (input.capability === "github-workspace" && normalizedConfig !== undefined) {
        logArgs.repository = ghConfig.repository
          ? `${ghConfig.repository.owner}/${ghConfig.repository.name}`
          : null;
        if (ghConfig.board) {
          logArgs.board = `${ghConfig.board.ownerType}:${ghConfig.board.owner}#${ghConfig.board.number}`;
        }
      }
      if (input.capability === "ai" && normalizedConfig !== undefined) {
        const aiCfg = readAppAiCapabilityConfig(result.snapshot.grants.ai.config);
        if (aiCfg.runCapUsd !== undefined) logArgs.runCapUsd = aiCfg.runCapUsd;
        if (aiCfg.dailyCapUsd !== undefined) logArgs.dailyCapUsd = aiCfg.dailyCapUsd;
        if (aiCfg.roleOverrides) logArgs.roleOverrides = aiCfg.roleOverrides;
      }
      if (input.capability === "external-links" && normalizedConfig !== undefined) {
        const linkCfg = readExternalLinksConfig(result.snapshot.grants["external-links"].config);
        logArgs.policy = linkCfg.policy;
        logArgs.allowedDomainCount = linkCfg.allowedDomains.length;
        if (linkCfg.allowedDomains.length > 0) {
          logArgs.allowedDomains = linkCfg.allowedDomains.slice(0, 10);
        }
      }
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: input.capability,
        method:
          (input.capability === "github-workspace" ||
            input.capability === "ai" ||
            input.capability === "external-links") &&
          input.enabled &&
          normalizedConfig !== undefined
            ? "configure"
            : input.enabled
              ? "grant"
              : "revoke",
        args: logArgs,
        durationMs: Date.now() - started,
        status: "ok",
        detail: result.autoEnabled.length
          ? `Auto-enabled: ${result.autoEnabled.join(", ")}`
          : result.disabled.length > 1
            ? `Disabled dependents: ${result.disabled.join(", ")}`
            : null,
      });
      if (!this.deps.window.isDestroyed()) {
        this.deps.window.webContents.send("scope:app-capabilities-changed", {
          tabId: input.tabId,
          snapshot: result.snapshot,
        });
      }
    }
    return result;
  }

  async readLog(tabId: string, limit?: number): Promise<AppCapabilityLogEntry[]> {
    await this.requireAppTab(tabId);
    return this.deps.artifacts.appCapabilities.readLog(tabId, limit);
  }

  private async requireVfsGrant(tabId: string): Promise<string | null> {
    await this.requireAppTab(tabId);
    const enabled = await this.deps.artifacts.appCapabilities.isEnabled(tabId, "vfs");
    return enabled ? null : 'Capability "vfs" is turned off for this app.';
  }

  async personVfsSnapshot(tabId: string): Promise<AppVfsPersonResult<VfsSnapshot>> {
    const deniedError = await this.requireVfsGrant(tabId);
    if (deniedError) return { ok: false, denied: true, error: deniedError };
    try {
      const result = await this.deps.artifacts.appVfs.snapshot(tabId);
      return { ok: true, result };
    } catch (failure) {
      return toVfsErrorResult(failure, "Could not read app files.");
    }
  }

  async personVfsRecentDeletes(tabId: string): Promise<AppVfsPersonResult<VfsDeletedEntry[]>> {
    const deniedError = await this.requireVfsGrant(tabId);
    if (deniedError) return { ok: false, denied: true, error: deniedError };
    try {
      const result = await this.deps.artifacts.appVfs.recentDeletes(tabId);
      return { ok: true, result };
    } catch (failure) {
      return toVfsErrorResult(failure, "Could not read recently deleted files.");
    }
  }

  async personVfsRead(input: AppVfsReadRequest): Promise<AppVfsPersonResult<VfsReadResult>> {
    const deniedError = await this.requireVfsGrant(input.tabId);
    if (deniedError) return { ok: false, denied: true, error: deniedError };
    try {
      const result = await this.deps.artifacts.appVfs.read(
        input.tabId,
        parseVfsRef(input.ref),
        input.limit,
      );
      return { ok: true, result };
    } catch (failure) {
      return toVfsErrorResult(failure, "Could not read file.");
    }
  }

  async personVfsHistory(input: AppVfsHistoryRequest): Promise<AppVfsPersonResult<VfsRevision[]>> {
    const deniedError = await this.requireVfsGrant(input.tabId);
    if (deniedError) return { ok: false, denied: true, error: deniedError };
    try {
      const result = await this.deps.artifacts.appVfs.history(input.tabId, parseVfsRef(input.ref));
      return { ok: true, result };
    } catch (failure) {
      return toVfsErrorResult(failure, "Could not read file history.");
    }
  }

  async personVfsApply(input: AppVfsApplyRequest): Promise<AppVfsPersonResult<VfsApplyResult>> {
    const started = Date.now();
    const deniedError = await this.requireVfsGrant(input.tabId);
    if (deniedError) {
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method: "apply",
        args: { opCount: input.ops.length },
        durationMs: Date.now() - started,
        status: "denied",
        detail: deniedError,
      });
      return { ok: false, denied: true, error: deniedError };
    }

    let method = "apply";
    let loggedArgs: unknown = { opCount: input.ops.length };
    try {
      if (input.ops.length === 0 || input.ops.length > MAX_VFS_BATCH_OPS) {
        throw new FileError(
          "InvalidOperation",
          "/",
          `apply requires between 1 and ${MAX_VFS_BATCH_OPS} operations.`,
        );
      }
      const ops = input.ops.map(parsePersonVfsOp);
      const summary = summarizePersonVfsOpsForLog(ops);
      method = summary.method;
      loggedArgs = summary.args;

      let totalBytes = 0;
      for (const op of ops) {
        if (op.op === "write") {
          totalBytes += op.bytes.byteLength;
          if (totalBytes > MAX_VFS_BATCH_BYTES) {
            throw new FileError(
              "FileTooLarge",
              "/",
              `Batch payload (${totalBytes} bytes) exceeds max batch size of ${MAX_VFS_BATCH_BYTES} bytes.`,
            );
          }
        }
      }

      const result = await this.deps.artifacts.appVfs.apply(input.tabId, ops, "person");
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method,
        args: loggedArgs,
        durationMs: Date.now() - started,
        status: "ok",
      });
      return { ok: true, result };
    } catch (failure) {
      const errResult = toVfsErrorResult(failure, "VFS operation failed.");
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method,
        args: loggedArgs,
        durationMs: Date.now() - started,
        status: "error",
        detail: errResult.code ? `${errResult.code}: ${errResult.error}` : errResult.error,
      });
      return errResult;
    }
  }

  async personVfsExport(input: AppVfsExportRequest): Promise<AppVfsExportResult> {
    const started = Date.now();
    const deniedError = await this.requireVfsGrant(input.tabId);
    if (deniedError) {
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method: "export",
        args: { ref: input.ref },
        durationMs: Date.now() - started,
        status: "denied",
        detail: deniedError,
      });
      return { ok: false, denied: true, error: deniedError };
    }

    try {
      const { entry, bytes } = await this.deps.artifacts.appVfs.read(
        input.tabId,
        parseVfsRef(input.ref),
      );
      const selection = await dialog.showSaveDialog(this.deps.window, {
        title: "Export app file",
        defaultPath: entry.name,
      });
      if (selection.canceled || !selection.filePath) {
        return { ok: true, exported: false };
      }
      await writeFile(selection.filePath, bytes);
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method: "export",
        args: { path: entry.path, size: entry.size },
        durationMs: Date.now() - started,
        status: "ok",
      });
      return { ok: true, exported: true };
    } catch (failure) {
      const errResult = toVfsErrorResult(failure, "Could not export file.");
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method: "export",
        args: { ref: input.ref },
        durationMs: Date.now() - started,
        status: "error",
        detail: errResult.code ? `${errResult.code}: ${errResult.error}` : errResult.error,
      });
      return errResult;
    }
  }

  async registerFrame(input: RegisterAppFrameRequest): Promise<void> {
    await this.requireAppTab(input.tabId);
    if (input.windowId !== "main") {
      const enabled = await this.deps.artifacts.appCapabilities.isEnabled(input.tabId, "windows");
      if (!enabled) {
        throw new Error('Capability "windows" is turned off for this app.');
      }
      if (!this.openWindows.get(input.tabId)?.has(input.windowId)) {
        throw new Error("Unknown floating window.");
      }
    }
    const frameName = appFrameName(input.tabId, input.channel);
    const target = this.frameTracker.findSrcdocFrame(frameName);
    if (!target) {
      throw new Error("The app document frame is not ready.");
    }
    if (input.windowId !== "main" && !this.openWindows.get(input.tabId)?.has(input.windowId)) {
      throw new Error("Unknown floating window.");
    }
    for (const [id, existing] of this.frames) {
      if (
        existing.tabId === input.tabId &&
        (existing.channel === input.channel || existing.windowId === input.windowId)
      ) {
        this.frames.delete(id);
        if (existing.channel !== input.channel) {
          this.aiRunner.abortForFrame(existing.tabId, existing.channel, existing.windowId);
          this.liveDrive.clearFrame(existing.tabId, existing.channel, existing.windowId);
        }
      }
    }
    this.frames.set(target.frameTreeNodeId, {
      tabId: input.tabId,
      channel: input.channel,
      windowId: input.windowId,
      frameName,
    });
  }

  unregisterFrame(input: UnregisterAppFrameRequest): void {
    this.aiRunner.abortForFrame(input.tabId, input.channel, input.windowId);
    this.liveDrive.clearFrame(input.tabId, input.channel, input.windowId);
    if (input.windowId && input.windowId !== "main") {
      this.openWindows.get(input.tabId)?.delete(input.windowId);
    }
    for (const [id, existing] of this.frames) {
      if (existing.tabId === input.tabId && existing.channel === input.channel) {
        this.frames.delete(id);
        if (existing.windowId !== "main") {
          this.openWindows.get(input.tabId)?.delete(existing.windowId);
        }
      }
    }
  }

  reportWebMcpTools(input: ReportAppWebMcpToolsRequest): void {
    const registered = this.findRegisteredFrame(input.tabId, input.channel);
    if (!registered) return;
    this.liveDrive.reportTools({
      tabId: registered.tabId,
      windowId: registered.windowId,
      channel: registered.channel,
      uiTools: input.uiTools,
      appTools: input.appTools,
    });
  }

  receiveDriveResult(input: AppLiveDriveResultRequest): void {
    this.liveDrive.receiveResult(input);
  }

  setDriveConfirmPending(input: AppLiveDriveConfirmStateRequest): void {
    this.liveDrive.setConfirmPending(input);
  }

  setTabActive(tabId: string, active: boolean): void {
    if (active) {
      this.activeTabId = tabId;
    } else if (this.activeTabId === tabId) {
      this.activeTabId = null;
    }
  }

  abortAiRun(input: AbortAppAiRunRequest): boolean {
    return this.aiRunner.abortRun(input.tabId, input.channel, input.runId);
  }

  stopDrive(tabId: string): boolean {
    const aiStopped = this.aiRunner.abortForTab(
      tabId,
      `Stopped by person (${INTERRUPTED_DETAIL}).`,
      "denied",
    );
    const driveStopped = this.liveDrive.stop(tabId, "Stopped by person.");
    return driveStopped || aiStopped;
  }

  readDriveTrace(tabId: string): AppLiveDriveTraceEntry[] {
    return this.liveDrive.readTrace(tabId);
  }

  clearDriveTrace(tabId: string): void {
    this.liveDrive.clearTrace(tabId);
  }

  checkCodeEditAllowed(tabId: string): string | null {
    return this.liveDrive.checkCodeEditAllowed(tabId);
  }

  async listApps(): Promise<AppSummary[]> {
    const ws = await this.deps.workspace();
    const appTabs = ws.tabs.filter((entry) => entry.type === APP_TAB_TYPE);
    const summaries = await Promise.all(
      appTabs.map(async (tab): Promise<AppSummary | null> => {
        let decoded: typeof AppTabCardState.Type;
        try {
          decoded = Schema.decodeUnknownSync(AppTabCardState)(tab.state);
        } catch {
          return null;
        }
        const snapshot = await this.deps.artifacts.appCapabilities.readGrants(tab.id);
        const capabilities: Record<string, boolean> = {};
        for (const def of CAPABILITIES) {
          capabilities[def.id] = snapshot.grants[def.id].enabled;
        }
        const windows = this.mountedWindowsForTab(tab.id);
        return {
          tabId: tab.id,
          title: tab.title,
          mode: decoded.data.mode ?? "edit",
          hidden: Boolean(tab.hidden),
          mounted: windows.includes("main"),
          capabilities,
          windows,
        };
      }),
    );
    return summaries.filter((entry): entry is AppSummary => entry !== null);
  }

  async listAppTools(tabId: string): Promise<Extract<AppsReply, { type: "tools" }>> {
    const { tab } = await this.requireAppTab(tabId).catch(() => {
      throw new ScopeError(404, "App tab not found.");
    });
    const snapshot = await this.deps.artifacts.appCapabilities.readGrants(tabId);
    const capabilities: Record<string, boolean> = {};
    for (const def of CAPABILITIES) {
      capabilities[def.id] = snapshot.grants[def.id].enabled;
    }
    const hostTools: string[] = [];
    if (capabilities.vfs) {
      hostTools.push(
        "vfs_list",
        "vfs_stat",
        "vfs_read",
        "vfs_write",
        "vfs_patch",
        "vfs_mkdir",
        "vfs_move",
        "vfs_delete",
        "vfs_glob",
        "vfs_grep",
      );
    }
    if (capabilities["github-workspace"]) {
      hostTools.push("github_snapshot", "github_pr_detail", "github_issue_detail");
    }
    if (capabilities.ai && capabilities["web-search"]) {
      hostTools.push("web_search");
    }
    const mountedWindows = this.mountedWindowsForTab(tabId);
    const windows = this.liveDrive.listToolsForTab(tabId, mountedWindows);
    return {
      type: "tools",
      tabId,
      title: tab.title,
      mounted: mountedWindows.includes("main"),
      capabilities,
      hostTools,
      windows,
    };
  }

  async driveApp(
    input: Omit<LiveDriveExecuteInput, "availableScreens">,
  ): Promise<LiveDriveExecuteResult> {
    const { cardId } = await this.requireAppTab(input.tabId).catch(() => {
      throw new ScopeError(404, "App tab not found.");
    });
    let availableScreens: string[] | undefined;
    if (input.action === "navigate") {
      const card = await this.deps.artifacts.canvases.card(input.tabId, cardId);
      const parts = card ? prototypeParts(card.content) : null;
      availableScreens = parts?.screens.map((screen) => screen.name) ?? [];
    }
    return this.liveDrive.execute({
      ...input,
      ...(availableScreens !== undefined ? { availableScreens } : {}),
    });
  }

  async handleAppsCommand(command: AppsCommand, signal?: AbortSignal): Promise<AppsReply> {
    if (command.action === "list") {
      return { type: "list", apps: await this.listApps() };
    }
    if (command.action === "tools") {
      return this.listAppTools(command.tabId);
    }
    if (command.action === "drive") {
      try {
        const result = await this.driveApp({
          tabId: command.tabId,
          actor: "cli",
          action: command.drive,
          ...(command.windowId !== undefined ? { windowId: command.windowId } : {}),
          ...(command.screen !== undefined ? { screen: command.screen } : {}),
          ...(command.steps !== undefined ? { steps: command.steps } : {}),
          ...(command.query !== undefined ? { query: command.query } : {}),
          ...(command.tool !== undefined ? { tool: command.tool } : {}),
          ...(command.args !== undefined ? { args: command.args } : {}),
          ...(signal ? { signal } : {}),
        });
        return {
          type: "drive",
          tabId: result.tabId,
          windowId: result.windowId,
          drive: result.drive,
          tool: result.tool,
          causeId: result.causeId,
          result: result.result,
        };
      } catch (failure) {
        if (failure instanceof ScopeError) throw failure;
        if (failure instanceof LiveDriveError) {
          const status =
            failure.code === "not-found"
              ? 404
              : failure.code === "invalid"
                ? 400
                : failure.code === "timeout"
                  ? 408
                  : 409;
          throw new ScopeError(status, failure.message, failure.code);
        }
        throw new ScopeError(
          500,
          failure instanceof Error ? failure.message : "Live app drive failed.",
        );
      }
    }
    await this.requireAppTab(command.tabId).catch(() => {
      throw new ScopeError(404, "App tab not found.");
    });
    const { op, ...rest } = command.vfs;
    const vfsResult = await executeAppVfsOperation({
      artifacts: this.deps.artifacts,
      tabId: command.tabId,
      actor: "cli",
      op,
      input: rest as Record<string, unknown>,
    });
    if (!vfsResult.ok) {
      throw new ScopeError(vfsResult.denied ? 403 : 400, vfsResult.error);
    }
    return {
      type: "vfs",
      tabId: command.tabId,
      op,
      result: vfsResult.result as Schema.Json,
    };
  }

  setAgentTurn(input: AppAgentTurnUpdate): void {
    if (input.active) {
      this.agentTurns.set(input.tabId, {
        causeId: input.causeId ?? null,
        actor: input.actor ?? "agent:chat",
      });
    } else {
      this.agentTurns.delete(input.tabId);
      this.liveDrive.stopIfActorPrefix(input.tabId, "agent:", "Agent turn stopped.");
    }
  }

  private clearFloatingWindows(tabId: string): void {
    this.openWindows.delete(tabId);
    for (const [id, frame] of this.frames) {
      if (frame.tabId === tabId && frame.windowId !== "main") {
        this.frames.delete(id);
      }
    }
  }

  async invoke(input: InvokeAppCapabilityRequest): Promise<InvokeAppCapabilityResult> {
    const started = Date.now();
    if (input.capability === "ai") {
      // Reserve the per-app run slot synchronously before any `await` to eliminate TOCTOU races.
      const registeredSync = this.findRegisteredFrame(input.tabId, input.channel);
      if (!registeredSync) {
        return { ok: false, denied: true, error: "Unregistered app frame." };
      }
      const rawRunId =
        input.args &&
        typeof input.args === "object" &&
        !Array.isArray(input.args) &&
        typeof (input.args as { runId?: unknown }).runId === "string" &&
        (input.args as { runId: string }).runId.length > 0 &&
        (input.args as { runId: string }).runId.length <= 128
          ? (input.args as { runId: string }).runId
          : randomUUID();
      const reservation = this.aiRunner.reserveSlot(
        input.tabId,
        input.channel,
        registeredSync.windowId,
        rawRunId,
      );
      if (!reservation.ok) {
        await this.recordLog({
          tabId: input.tabId,
          actor: "app",
          capability: "ai",
          method: input.method,
          args: { reason: "concurrent-run" },
          durationMs: Date.now() - started,
          status: "denied",
          detail: reservation.error,
        }).catch(() => {});
        return { ok: false, denied: true, code: "busy", error: reservation.error };
      }
      try {
        const { tab } = await this.requireAppTab(input.tabId);
        return await this.aiRunner.execute({
          slot: reservation.slot,
          method: input.method,
          rawArgs: input.args,
          tabHidden: Boolean(tab.hidden),
        });
      } finally {
        this.aiRunner.releaseSlot(input.tabId, reservation.slot.token);
      }
    }

    const { cardId } = await this.requireAppTab(input.tabId);
    const registered = this.findRegisteredFrame(input.tabId, input.channel);
    if (!registered) {
      return { ok: false, denied: true, error: "Unregistered app frame." };
    }

    const activeDrive = this.liveDrive.activeForTab(input.tabId);
    const activeAi = this.aiRunner.activeForTab(input.tabId);
    const turn = this.agentTurns.get(input.tabId);
    const verifiedCause =
      input.causeId &&
      ((activeDrive && input.causeId === activeDrive.causeId) ||
        (activeAi && input.causeId === activeAi.causeId))
        ? input.causeId
        : null;
    const causeId = verifiedCause ?? turn?.causeId ?? activeAi?.causeId ?? null;
    const actor =
      input.capability === "vfs" || input.capability === "github-workspace" || activeDrive
        ? "app"
        : (turn?.actor ?? activeAi?.actor ?? "app");
    const enabled = await this.deps.artifacts.appCapabilities.isEnabled(
      input.tabId,
      input.capability,
    );
    if (!enabled) {
      const error = `Capability "${input.capability}" is turned off for this app.`;
      await this.recordLog({
        tabId: input.tabId,
        actor,
        capability: input.capability,
        method: input.method,
        args:
          input.capability === "vfs"
            ? summarizeVfsArgsForLog(input.method, input.args)
            : input.capability === "github-workspace"
              ? summarizeGitHubWorkspaceArgsForLog(input.method, input.args)
              : input.args,
        durationMs: Date.now() - started,
        status: "denied",
        detail: error,
        causeId,
      });
      return { ok: false, denied: true, error };
    }

    if (input.capability === "external-links") {
      return this.invokeExternalLinks(input, {
        started,
        actor,
        causeId,
        agentTurn: Boolean(activeDrive || turn || activeAi),
      });
    }
    if (input.capability === "vfs") {
      return this.invokeVfs(input, { cardId, started, actor, causeId });
    }
    if (input.capability === "github-workspace") {
      return this.invokeGitHubWorkspace(input, { started, actor, causeId });
    }
    if (input.capability === "windows") {
      return this.invokeWindows(input, {
        cardId,
        windowId: registered.windowId,
        started,
        actor,
        causeId,
      });
    }
    const error =
      input.capability === "web-search"
        ? 'Capability "web-search" is only available via the web_search tool inside ai.run.'
        : `Unsupported capability invocation: ${String(input.capability)}`;
    await this.logError(input, { started, actor, causeId }, error);
    return { ok: false, error };
  }

  private async invokeGitHubWorkspace(
    input: InvokeAppCapabilityRequest,
    meta: { started: number; actor: string; causeId: string | null },
  ): Promise<InvokeAppCapabilityResult> {
    const store = this.deps.artifacts.githubWorkspaces;
    const args =
      input.args && typeof input.args === "object" && !Array.isArray(input.args)
        ? (input.args as Record<string, unknown>)
        : {};
    const loggedArgs = summarizeGitHubWorkspaceArgsForLog(input.method, args);

    try {
      let result: unknown;
      let detail: string | undefined;
      switch (input.method) {
        case "snapshot": {
          const snapshot = await store.snapshotByTab(input.tabId);
          result = toAppGitHubWorkspaceSnapshot(snapshot);
          break;
        }
        case "sync": {
          if (!this.githubSyncLimiter.allow(input.tabId, this.now())) {
            const snapshot = await store.snapshotByTab(input.tabId);
            result = toAppGitHubWorkspaceSnapshot(snapshot);
            detail = `Skipped sync during ${Math.ceil(this.githubSyncCooldownMs / 1000)}s cooldown; returned cached snapshot.`;
            break;
          }
          const snapshot = await store.syncTab(input.tabId);
          result = toAppGitHubWorkspaceSnapshot(snapshot);
          break;
        }
        case "prDetail": {
          const nodeId = decode(WorkspaceNodeId, args.nodeId);
          const captured =
            args.captured === undefined ? undefined : decode(WorkspaceCommitPair, args.captured);
          result = await store.prDetailByTab(input.tabId, nodeId, captured);
          break;
        }
        case "loadPrDetails": {
          const nodeIds = decode(
            Schema.Array(WorkspaceNodeId).check(
              Schema.isMinLength(1),
              Schema.isMaxLength(MAX_WORKSPACE_DETAIL_IDS),
              Schema.makeFilter((ids) => new Set(ids).size === ids.length),
            ),
            args.nodeIds,
          );
          result = await store.prDetailsByTab(input.tabId, nodeIds);
          break;
        }
        case "issueDetail": {
          const nodeId = decode(WorkspaceNodeId, args.nodeId);
          result = await store.issueDetailByTab(input.tabId, nodeId);
          break;
        }
        default: {
          const error = `Unknown github-workspace method: ${input.method}`;
          await this.recordLog({
            tabId: input.tabId,
            actor: meta.actor,
            capability: "github-workspace",
            method: input.method,
            args: loggedArgs,
            durationMs: Date.now() - meta.started,
            status: "error",
            detail: error,
            causeId: meta.causeId,
          });
          return { ok: false, error };
        }
      }

      await this.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "github-workspace",
        method: input.method,
        args: loggedArgs,
        durationMs: Date.now() - meta.started,
        status: "ok",
        ...(detail ? { detail } : {}),
        causeId: meta.causeId,
      });
      return { ok: true, result };
    } catch (failure) {
      const error =
        failure instanceof Error ? failure.message : "GitHub workspace operation failed.";
      await this.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "github-workspace",
        method: input.method,
        args: loggedArgs,
        durationMs: Date.now() - meta.started,
        status: "error",
        detail: error,
        causeId: meta.causeId,
      });
      return { ok: false, error };
    }
  }

  private async checkVfsCompatibility(tabId: string, cardId: string): Promise<string | null> {
    const [card, dataState] = await Promise.all([
      this.deps.artifacts.canvases.card(tabId, cardId),
      this.deps.artifacts.appMigrations.readDataState(tabId),
    ]);
    if (!card) {
      return "This app card is no longer available.";
    }
    const parts = prototypeParts(card.content);
    const apiStatus = checkAppApiCompatibility(parts.meta.api);
    if (apiStatus !== "supported") {
      return `App VFS access is paused: app targets unsupported Scope API v${parts.meta.api}.`;
    }
    if (parts.meta.dataVersion !== dataState.dataVersion) {
      return `App VFS access is paused: code expects data v${parts.meta.dataVersion}, while live data is at v${dataState.dataVersion}.`;
    }
    return null;
  }

  private async checkVfsCompatibilityForTab(tabId: string): Promise<string | null> {
    let cardId: string;
    try {
      ({ cardId } = await this.requireAppTab(tabId));
    } catch {
      return "This app tab is no longer open.";
    }
    return this.checkVfsCompatibility(tabId, cardId);
  }

  private async invokeVfs(
    input: InvokeAppCapabilityRequest,
    meta: { cardId: string; started: number; actor: string; causeId: string | null },
  ): Promise<InvokeAppCapabilityResult> {
    const vfs = this.deps.artifacts.appVfs;
    const args =
      input.args && typeof input.args === "object" && !Array.isArray(input.args)
        ? (input.args as Record<string, unknown>)
        : {};
    const loggedArgs = summarizeVfsArgsForLog(input.method, args);

    // Main-process guard: never let an app frame read or write live VFS while its code's
    // API version is unsupported or its dataVersion disagrees with host app_data_state.
    const compatError = await this.checkVfsCompatibility(input.tabId, meta.cardId);
    if (compatError) {
      await this.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "vfs",
        method: input.method,
        args: loggedArgs,
        durationMs: Date.now() - meta.started,
        status: "denied",
        detail: compatError,
        causeId: meta.causeId,
      });
      return { ok: false, denied: true, error: compatError };
    }

    try {
      let result: unknown;
      switch (input.method) {
        case "stat":
          result = await vfs.stat(input.tabId, parseVfsRef(args.ref));
          break;
        case "list":
          result = await vfs.list(
            input.tabId,
            args.ref === undefined ? "/" : parseVfsRef(args.ref),
          );
          break;
        case "walk":
          result = await vfs.walk(
            input.tabId,
            args.ref === undefined ? "/" : parseVfsRef(args.ref),
          );
          break;
        case "read": {
          const limit =
            args.limit === undefined
              ? undefined
              : typeof args.limit === "number"
                ? args.limit
                : (() => {
                    throw new FileError("InvalidOperation", "", "limit must be a number.");
                  })();
          result = await vfs.read(input.tabId, parseVfsRef(args.ref), limit);
          break;
        }
        case "readRange": {
          if (typeof args.start !== "number" || typeof args.length !== "number") {
            throw new FileError(
              "InvalidOperation",
              "",
              "readRange requires numeric start and length.",
            );
          }
          result = await vfs.readRange(input.tabId, parseVfsRef(args.ref), args.start, args.length);
          break;
        }
        case "history":
          result = await vfs.history(input.tabId, parseVfsRef(args.ref));
          break;
        case "snapshot":
          result = await vfs.snapshot(input.tabId);
          break;
        case "mkdir": {
          const op = parseAppVfsOp({ op: "mkdir", path: args.path, parents: args.parents });
          const applied = await vfs.apply(input.tabId, [op], "app");
          result = applied.results[0];
          break;
        }
        case "write": {
          const op = parseAppVfsOp({
            op: "write",
            ref: args.ref,
            bytes: args.bytes,
            ifVersion: args.ifVersion,
            parents: args.parents,
          });
          const applied = await vfs.apply(input.tabId, [op], "app");
          result = applied.results[0];
          break;
        }
        case "rename": {
          const op = parseAppVfsOp({ op: "rename", ref: args.ref, name: args.name });
          const applied = await vfs.apply(input.tabId, [op], "app");
          result = applied.results[0];
          break;
        }
        case "move": {
          const op = parseAppVfsOp({
            op: "move",
            ref: args.ref,
            to: args.to,
            overwrite: args.overwrite,
            parents: args.parents,
          });
          const applied = await vfs.apply(input.tabId, [op], "app");
          result = applied.results[0];
          break;
        }
        case "copy": {
          const op = parseAppVfsOp({
            op: "copy",
            ref: args.ref,
            to: args.to,
            overwrite: args.overwrite,
            parents: args.parents,
          });
          const applied = await vfs.apply(input.tabId, [op], "app");
          result = applied.results[0];
          break;
        }
        case "remove": {
          const op = parseAppVfsOp({
            op: "remove",
            ref: args.ref,
            recursive: args.recursive,
            ifVersion: args.ifVersion,
          });
          await vfs.apply(input.tabId, [op], "app");
          result = null;
          break;
        }
        case "apply": {
          if (!Array.isArray(args.ops) || args.ops.length > MAX_VFS_BATCH_OPS) {
            throw new FileError(
              "InvalidOperation",
              "",
              `apply requires an array of at most ${MAX_VFS_BATCH_OPS} operations.`,
            );
          }
          const ops = args.ops.map(parseAppVfsOp);
          let totalBytes = 0;
          for (const op of ops) {
            if (op.op === "write") {
              totalBytes += op.bytes.byteLength;
              if (totalBytes > MAX_VFS_BATCH_BYTES) {
                throw new FileError(
                  "FileTooLarge",
                  "/",
                  `Batch payload (${totalBytes} bytes) exceeds max batch size of ${MAX_VFS_BATCH_BYTES} bytes.`,
                );
              }
            }
          }
          result = await vfs.apply(input.tabId, ops, "app");
          break;
        }
        default: {
          const error = `Unknown vfs method: ${input.method}`;
          await this.recordLog({
            tabId: input.tabId,
            actor: meta.actor,
            capability: "vfs",
            method: input.method,
            args: loggedArgs,
            durationMs: Date.now() - meta.started,
            status: "error",
            detail: error,
            causeId: meta.causeId,
          });
          return { ok: false, error };
        }
      }

      await this.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "vfs",
        method: input.method,
        args: loggedArgs,
        durationMs: Date.now() - meta.started,
        status: "ok",
        causeId: meta.causeId,
      });
      return { ok: true, result };
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "VFS operation failed.";
      const code = failure instanceof FileError ? failure.reason : undefined;
      const path = failure instanceof FileError ? failure.path : undefined;
      await this.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "vfs",
        method: input.method,
        args: loggedArgs,
        durationMs: Date.now() - meta.started,
        status: "error",
        detail: code ? `${code}: ${error}` : error,
        causeId: meta.causeId,
      });
      return {
        ok: false,
        error,
        ...(code ? { code } : {}),
        ...(path !== undefined ? { path } : {}),
      };
    }
  }

  private async invokeExternalLinks(
    input: InvokeAppCapabilityRequest,
    meta: { started: number; actor: string; causeId: string | null; agentTurn: boolean },
  ): Promise<InvokeAppCapabilityResult> {
    if (input.method !== "open") {
      const error = `Unknown external-links method: ${input.method}`;
      await this.logError(input, meta, error);
      return { ok: false, error };
    }
    const rawUrl =
      input.args && typeof input.args === "object" && "url" in input.args
        ? (input.args as { url: unknown }).url
        : input.args;
    let parsed: URL;
    try {
      parsed = validateExternalUrl(typeof rawUrl === "string" ? rawUrl : "");
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "Invalid external URL.";
      await this.logError(input, meta, error);
      return { ok: false, error };
    }
    const safeLoggedUrl = sanitizeUrlForLog(parsed.href);
    if (!this.linkLimiter.allow(input.tabId)) {
      const error = "Too many external links opened at once. Try again in a moment.";
      await this.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - meta.started,
        status: "denied",
        detail: "External link rate limit exceeded.",
        causeId: meta.causeId,
      });
      return { ok: false, denied: true, error };
    }

    const grantsSnapshot = await this.deps.artifacts.appCapabilities.readGrants(input.tabId);
    const linkConfig = readExternalLinksConfig(grantsSnapshot.grants["external-links"].config);
    const policyDecision = evaluateExternalLinkPolicy({
      hostname: parsed.hostname,
      config: linkConfig,
      activeRun: meta.agentTurn || meta.causeId !== null,
    });

    if (policyDecision.requiresConfirmation && policyDecision.reason !== null) {
      this.pruneExpiredConfirmations();
      const token = randomUUID();
      const confirmation = {
        token,
        url: parsed.href,
        causeId: meta.causeId,
        reason: policyDecision.reason,
        policy: policyDecision.policy,
        outsideAllowlist: policyDecision.outsideAllowlist,
        host: parsed.host,
      };
      this.confirmations.set(token, {
        tabId: input.tabId,
        channel: input.channel,
        url: parsed.href,
        causeId: meta.causeId,
        reason: policyDecision.reason,
        policy: policyDecision.policy,
        outsideAllowlist: policyDecision.outsideAllowlist,
        host: parsed.host,
        createdAt: Date.now(),
      });
      return {
        ok: false,
        needsConfirmation: true,
        confirmation,
      };
    }

    try {
      await this.openUrl(parsed.href);
      await this.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - meta.started,
        status: "ok",
        causeId: meta.causeId,
      });
      return { ok: true, result: { url: parsed.href } };
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "Could not open external link.";
      await this.logError(input, meta, error);
      return { ok: false, error };
    }
  }

  async confirmExternalLink(
    input: ConfirmAppCapabilityRequest,
  ): Promise<InvokeAppCapabilityResult> {
    const started = Date.now();
    this.pruneExpiredConfirmations();
    const pending = this.confirmations.get(input.token);
    if (!pending || pending.tabId !== input.tabId) {
      return { ok: false, error: "This link confirmation has expired." };
    }
    this.confirmations.delete(input.token);

    const safeLoggedUrl = sanitizeUrlForLog(pending.url);
    if (!input.allow) {
      const error = "Opening external link was denied.";
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - started,
        status: "denied",
        detail: "Denied by person.",
        causeId: pending.causeId,
      });
      return { ok: false, denied: true, error };
    }

    const enabled = await this.deps.artifacts.appCapabilities.isEnabled(
      input.tabId,
      "external-links",
    );
    if (!enabled) {
      const error = 'Capability "external-links" is turned off for this app.';
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - started,
        status: "denied",
        detail: error,
        causeId: pending.causeId,
      });
      return { ok: false, denied: true, error };
    }

    try {
      await this.openUrl(pending.url);
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - started,
        status: "ok",
        detail: "Confirmed by person.",
        causeId: pending.causeId,
      });
      return { ok: true, result: { url: pending.url } };
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "Could not open external link.";
      await this.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - started,
        status: "error",
        detail: error,
        causeId: pending.causeId,
      });
      return { ok: false, error };
    }
  }

  private async invokeWindows(
    input: InvokeAppCapabilityRequest,
    meta: {
      cardId: string;
      windowId: string;
      started: number;
      actor: string;
      causeId: string | null;
    },
  ): Promise<InvokeAppCapabilityResult> {
    if (input.method === "open") {
      return this.invokeWindowOpen(input, meta);
    }
    if (input.method === "close") {
      return this.invokeWindowClose(input, meta);
    }
    if (input.method === "broadcast") {
      return this.invokeWindowBroadcast(input, meta);
    }
    const error = `Unknown windows method: ${input.method}`;
    await this.logError(input, meta, error);
    return { ok: false, error };
  }

  private async invokeWindowOpen(
    input: InvokeAppCapabilityRequest,
    meta: { cardId: string; started: number; actor: string; causeId: string | null },
  ): Promise<InvokeAppCapabilityResult> {
    let params: ReturnType<typeof appWindowRequest>;
    try {
      params = appWindowRequest(input.args);
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "Invalid window options.";
      await this.logError(input, meta, error);
      return { ok: false, error };
    }

    // Reserve the slot synchronously before awaiting so concurrent open calls cannot exceed the cap.
    const open = this.windowSet(input.tabId);
    if (open.size >= MAX_FLOATING_WINDOWS) {
      const error = `Close a window before opening another. Up to ${MAX_FLOATING_WINDOWS} windows are supported.`;
      await this.logError(input, meta, error);
      return { ok: false, error };
    }
    const id = randomUUID();
    open.add(id);
    const releaseSlot = () => {
      open.delete(id);
      this.openWindows.get(input.tabId)?.delete(id);
    };

    let card;
    try {
      card = await this.deps.artifacts.canvases.card(input.tabId, meta.cardId);
      const stillEnabled = await this.deps.artifacts.appCapabilities.isEnabled(
        input.tabId,
        "windows",
      );
      if (!stillEnabled || !this.openWindows.get(input.tabId)?.has(id)) {
        releaseSlot();
        const error = 'Capability "windows" is turned off for this app.';
        await this.recordLog({
          tabId: input.tabId,
          actor: meta.actor,
          capability: "windows",
          method: "open",
          args: { screen: params.screen },
          durationMs: Date.now() - meta.started,
          status: "denied",
          detail: error,
          causeId: meta.causeId,
        });
        return { ok: false, denied: true, error };
      }
    } catch (failure) {
      releaseSlot();
      throw failure;
    }

    const parts = card ? prototypeParts(card.content) : null;
    const screenRecord = parts?.screens.find((entry) => entry.name === params.screen);
    if (!screenRecord) {
      releaseSlot();
      const error = `There is no saved screen named "${params.screen}".`;
      await this.logError(input, meta, error);
      return { ok: false, error };
    }

    const title = params.title ?? screenRecord.title ?? screenRecord.name;
    await this.recordLog({
      tabId: input.tabId,
      actor: meta.actor,
      capability: "windows",
      method: "open",
      args: { screen: params.screen, title },
      durationMs: Date.now() - meta.started,
      status: "ok",
      causeId: meta.causeId,
    });
    return {
      ok: true,
      result: { id, screen: params.screen, title, context: params.context },
    };
  }

  private async invokeWindowClose(
    input: InvokeAppCapabilityRequest,
    meta: { windowId: string; started: number; actor: string; causeId: string | null },
  ): Promise<InvokeAppCapabilityResult> {
    const rawId =
      input.args && typeof input.args === "object" && "id" in input.args
        ? (input.args as { id?: unknown }).id
        : undefined;
    if (rawId !== undefined && typeof rawId !== "string") {
      const error = "Window ID must be a string.";
      await this.logError(input, meta, error);
      return { ok: false, error };
    }
    const targetId = rawId ?? meta.windowId;
    const closed =
      Boolean(targetId) &&
      targetId !== "main" &&
      Boolean(this.openWindows.get(input.tabId)?.delete(targetId));
    if (closed) {
      await this.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "windows",
        method: "close",
        args: { id: targetId },
        durationMs: Date.now() - meta.started,
        status: "ok",
        causeId: meta.causeId,
      });
    }
    return { ok: true, result: { id: rawId ?? targetId } };
  }

  private async invokeWindowBroadcast(
    input: InvokeAppCapabilityRequest,
    meta: { started: number; actor: string; causeId: string | null },
  ): Promise<InvokeAppCapabilityResult> {
    const rawValue =
      input.args && typeof input.args === "object" && "value" in input.args
        ? (input.args as { value: unknown }).value
        : input.args;
    let payload: unknown;
    try {
      payload = windowJSON(rawValue ?? null);
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "Invalid broadcast payload.";
      await this.logError(input, meta, error);
      return { ok: false, error };
    }
    return { ok: true, result: payload };
  }

  private async logError(
    input: InvokeAppCapabilityRequest,
    meta: { started: number; actor: string; causeId: string | null },
    detail: string,
  ): Promise<void> {
    await this.recordLog({
      tabId: input.tabId,
      actor: meta.actor,
      capability: input.capability,
      method: input.method,
      args: input.args,
      durationMs: Date.now() - meta.started,
      status: "error",
      detail,
      causeId: meta.causeId,
    });
  }

  private pruneExpiredConfirmations(): void {
    const cutoff = Date.now() - CONFIRMATION_TTL_MS;
    for (const [token, entry] of this.confirmations) {
      if (entry.createdAt < cutoff) this.confirmations.delete(token);
    }
  }

  hiddenTabs(ids: readonly string[]): void {
    for (const id of ids) {
      if (this.activeTabId === id) this.activeTabId = null;
      this.aiRunner.abortForTab(id, `App tab hidden (${INTERRUPTED_DETAIL}).`);
    }
  }

  cancelTabs(ids: readonly string[]): void {
    const removed = new Set(ids);
    if (this.activeTabId && removed.has(this.activeTabId)) {
      this.activeTabId = null;
    }
    for (const [nodeId, frame] of this.frames) {
      if (removed.has(frame.tabId)) this.frames.delete(nodeId);
    }
    for (const [token, confirmation] of this.confirmations) {
      if (removed.has(confirmation.tabId)) this.confirmations.delete(token);
    }
    for (const id of ids) {
      this.aiRunner.abortForTab(id, `App tab closed or trashed (${INTERRUPTED_DETAIL}).`);
      this.aiRunner.clearWebSearchCacheForTab(id);
      this.liveDrive.clearTab(id);
      this.openWindows.delete(id);
      this.agentTurns.delete(id);
      this.linkLimiter.clear(id);
      this.githubSyncLimiter.clear(id);
      this.failureLogLimiter.clear(id);
      for (const cap of CAPABILITIES) {
        this.okLogLimiter.clear(`${id}:${cap.id}`);
      }
    }
    this.deps.githubWorkspaceSync?.cancelTabs(ids);
    this.frameTracker.prune();
  }

  dispose(): void {
    this.aiRunner.abortAll(`Scope is shutting down (${INTERRUPTED_DETAIL}).`, "error");
    this.aiRunner.clearAllWebSearchCache();
    this.stopSettingsWatch();
    this.liveDrive.dispose();
    this.stopLogWatch();
    this.stopVfsDeletedWatch();
    this.stopGitHubWorkspaceWatch();
    this.stopVfsWatch();
    this.navWatcher.dispose();
    this.frameTracker.dispose();
    this.frames.clear();
    this.openWindows.clear();
    this.agentTurns.clear();
    this.confirmations.clear();
    this.linkLimiter.clearAll();
    this.githubSyncLimiter.clearAll();
    this.failureLogLimiter.clearAll();
    this.okLogLimiter.clearAll();
  }
}

function toVfsErrorResult(
  failure: unknown,
  fallback: string,
): { readonly ok: false; readonly error: string; readonly code?: string; readonly path?: string } {
  const error = failure instanceof Error ? failure.message : fallback;
  const code = failure instanceof FileError ? failure.reason : undefined;
  const path = failure instanceof FileError ? failure.path : undefined;
  return {
    ok: false,
    error,
    ...(code ? { code } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}
