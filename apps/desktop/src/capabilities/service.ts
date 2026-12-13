import type { BrowserWindow } from "electron";
import { ScopeError } from "@irudd-scope/protocol";
import type { AppsCommand, AppsReply, AppSummary } from "@irudd-scope/protocol/apps";
import type { DesktopStore } from "../desktop-store.ts";
import { sanitizeUrlForLog } from "../library/app-capability-store.ts";
import type { ArtifactStore } from "../library/store.ts";
import { prototypeParts } from "../prototype/assemble.ts";
import type { Workspace } from "../workspace/contract.ts";
import { AppAgentTurnTracker, checkAppVfsPauseReason, requireAppTab } from "./app-state.ts";
import type { OpenRouterAiClient } from "./ai/openrouter.ts";
import { AppsCommandController } from "./apps-command.ts";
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
  createBurstRateLimiter,
  createDirectChildFrameTracker,
  createFrameNavigationWatcher,
  type DirectChildFrameTracker,
} from "./external-links.ts";
import type { GitHubWorkspaceSync } from "./github-workspace/sync.ts";
import {
  LiveDriveCoordinator,
  type LiveDriveExecuteInput,
  type LiveDriveExecuteResult,
} from "./live-drive.ts";
import {
  summarizeArgsForProvider,
  type ActiveCapabilityRun,
  type CapabilityLogInput,
  type CapabilityProvider,
  type RegisteredAppFrame,
} from "./provider.ts";
import { GITHUB_SYNC_COOLDOWN_MS } from "./providers/github-workspace.ts";
import { createDefaultCapabilityProviders } from "./providers/index.ts";
import { CAPABILITIES, type CapabilityId } from "./registry.ts";
import {
  executeAppVfsOperation,
  type VfsPausePolicy,
  type VfsToolExecutionResult,
} from "./vfs/agent-tools.ts";
import { PersonVfsController } from "./vfs/person-controller.ts";
import type {
  VfsApplyResult,
  VfsAuthor,
  VfsDeletedEntry,
  VfsReadResult,
  VfsRevision,
  VfsSnapshot,
} from "./vfs/types.ts";

export { GITHUB_SYNC_COOLDOWN_MS };

const FAILURE_LOG_BURST_MAX = 20;
const FAILURE_LOG_BURST_WINDOW_MS = 60_000;
const OK_LOG_BURST_MAX = 30;
const OK_LOG_BURST_WINDOW_MS = 60_000;
const APP_FRAME_TAB_RE =
  /^scope-app-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/i;

export type AppCapabilitiesServiceDeps = {
  readonly window: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly store?: DesktopStore;
  readonly workspace: () => Promise<Workspace>;
  readonly agentTurns?: AppAgentTurnTracker;
  readonly githubWorkspaceSync?: GitHubWorkspaceSync;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly openRouter?: OpenRouterAiClient;
  readonly now?: () => number;
  readonly githubSyncCooldownMs?: number;
  readonly aiToolTimeoutMs?: number;
  readonly liveDriveTimeoutMs?: number;
};

export class AppCapabilitiesService {
  private readonly frames = new Map<number, RegisteredAppFrame>();
  private readonly agentTurns: AppAgentTurnTracker;
  private readonly stopTurnEndWatch: () => void;
  private activeTabId: string | null = null;
  private readonly failureLogLimiter = createBurstRateLimiter({
    maxBurst: FAILURE_LOG_BURST_MAX,
    windowMs: FAILURE_LOG_BURST_WINDOW_MS,
  });
  private readonly okLogLimiter = createBurstRateLimiter({
    maxBurst: OK_LOG_BURST_MAX,
    windowMs: OK_LOG_BURST_WINDOW_MS,
  });
  private readonly frameTracker: DirectChildFrameTracker;
  private readonly navWatcher: { dispose: () => void };
  private readonly stopLogWatch: () => void;
  private readonly stopSettingsWatch: () => void;
  private readonly liveDrive: LiveDriveCoordinator;
  private readonly providers: Map<CapabilityId, CapabilityProvider>;
  private readonly abortAiRunHandler: (input: AbortAppAiRunRequest) => boolean;
  private readonly confirmExternalLinkHandler: (
    input: ConfirmAppCapabilityRequest,
  ) => Promise<InvokeAppCapabilityResult>;
  private readonly personVfs: PersonVfsController;
  private readonly appsCommand: AppsCommandController;

  constructor(private readonly deps: AppCapabilitiesServiceDeps) {
    this.agentTurns = deps.agentTurns ?? new AppAgentTurnTracker();
    const now = deps.now ?? (() => Date.now());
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
    this.stopLogWatch = deps.artifacts.appCapabilities.onLog((entry) => {
      this.sendToRenderer("scope:app-capability-log-entry", entry);
    });
    this.liveDrive = new LiveDriveCoordinator({
      findFrame: (tabId, windowId) => this.findRegisteredFrameByWindow(tabId, windowId),
      sendCommand: (event) => this.sendToRenderer("scope:app-drive-command", event),
      sendAbort: (event) => this.sendToRenderer("scope:app-drive-abort", event),
      sendState: (event) => this.sendToRenderer("scope:app-drive-state", event),
      sendTrace: (entry) => this.sendToRenderer("scope:app-drive-trace", entry),
      onStopCause: (tabId, causeId) => {
        for (const provider of this.providers.values()) {
          provider.onStopCause?.(tabId, causeId);
        }
      },
      recordLog: (entry) => this.recordLog(entry),
      ...(deps.liveDriveTimeoutMs !== undefined ? { timeoutMs: deps.liveDriveTimeoutMs } : {}),
    });
    this.stopTurnEndWatch = this.agentTurns.onTurnEnded((tabId) => {
      this.liveDrive.stopIfActorPrefix(tabId, "agent:", "Agent turn stopped.");
    });

    const recordLog = (entry: CapabilityLogInput) => this.recordLog(entry);
    const registered = createDefaultCapabilityProviders({
      window: deps.window,
      artifacts: deps.artifacts,
      store: deps.store,
      workspace: deps.workspace,
      githubWorkspaceSync: deps.githubWorkspaceSync,
      openExternal: deps.openExternal,
      openRouter: deps.openRouter,
      now,
      githubSyncCooldownMs: deps.githubSyncCooldownMs,
      aiToolTimeoutMs: deps.aiToolTimeoutMs,
      isActiveTab: (tabId) => this.activeTabId === tabId,
      hasRegisteredTabFrame: (tabId) => this.hasRegisteredTabFrame(tabId),
      clearNonMainFrames: (tabId) => this.clearNonMainFrames(tabId),
      callAppVfsTool: (input) =>
        this.callAppTool({
          tabId: input.tabId,
          actor: input.actor,
          tool: input.tool,
          input: input.input,
          causeId: input.causeId,
          pausePolicy: "block-all",
        }),
      listWindowWebMcpTools: (tabId, windowId) =>
        this.liveDrive.listToolsForTab(tabId, [windowId])[0],
      executeWebMcpTool: (driveInput) => this.driveApp(driveInput),
      recordLog,
    });
    this.providers = registered.providers;
    this.abortAiRunHandler = registered.abortAiRun;
    this.confirmExternalLinkHandler = registered.confirmExternalLink;

    this.personVfs = new PersonVfsController({
      window: deps.window,
      artifacts: deps.artifacts,
      workspace: deps.workspace,
      recordLog,
    });
    this.appsCommand = new AppsCommandController({
      artifacts: deps.artifacts,
      workspace: deps.workspace,
      providers: this.providers,
      mountedWindowsForTab: (tabId) => this.mountedWindowsForTab(tabId),
      listToolsForTab: (tabId, mountedWindows) =>
        this.liveDrive.listToolsForTab(tabId, mountedWindows),
      driveApp: (input) => this.driveApp(input),
      callAppTool: (input) => this.callAppTool(input),
    });

    this.stopSettingsWatch =
      deps.store?.onSettingsChanged((nextSettings) => {
        for (const provider of this.providers.values()) {
          provider.onSettingsChanged?.(nextSettings);
        }
      }) ?? (() => {});
  }

  private sendToRenderer(channel: string, payload: unknown): void {
    if (!this.deps.window.isDestroyed()) {
      this.deps.window.webContents.send(channel, payload);
    }
  }

  private findRegisteredFrame(tabId: string, channel: string): RegisteredAppFrame | undefined {
    for (const frame of this.frames.values()) {
      if (frame.tabId === tabId && frame.channel === channel) return frame;
    }
    return undefined;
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

  private clearNonMainFrames(tabId: string): void {
    for (const [id, frame] of this.frames) {
      if (frame.tabId === tabId && frame.windowId !== "main") {
        this.frames.delete(id);
      }
    }
  }

  private activeProviderRun(tabId: string): ActiveCapabilityRun | undefined {
    for (const provider of this.providers.values()) {
      const active = provider.activeRunForTab?.(tabId);
      if (active) return active;
    }
    return undefined;
  }

  private notifyFrameRemoved(
    tabId: string,
    channel: string,
    windowId: string,
    options?: { readonly replaced?: boolean },
  ): void {
    for (const provider of this.providers.values()) {
      provider.onFrameRemoved?.(tabId, channel, windowId, options);
    }
  }

  private logBlockedNavigation(tabId: string, rawUrl: string): void {
    const turn = this.agentTurns.get(tabId);
    const activeRun = this.activeProviderRun(tabId);
    void this.recordLog({
      tabId,
      actor: turn?.actor ?? activeRun?.actor ?? "app",
      capability: "external-links",
      method: "navigate",
      args: { url: sanitizeUrlForLog(rawUrl) },
      durationMs: 0,
      status: "denied",
      detail: "Blocked unintercepted frame navigation.",
      causeId: turn?.causeId ?? activeRun?.causeId ?? null,
    }).catch(() => {});
  }

  private async recordLog(entry: CapabilityLogInput): Promise<void> {
    if (entry.actor !== "person") {
      if (entry.status === "denied" || entry.status === "error") {
        if (!this.failureLogLimiter.allow(entry.tabId)) return;
      } else if (!this.okLogLimiter.allow(`${entry.tabId}:${entry.capability}`)) {
        return;
      }
    }
    await this.deps.artifacts.appCapabilities.recordLog(entry);
  }

  async readGrants(tabId: string): Promise<AppCapabilitiesSnapshot> {
    await requireAppTab(this.deps.workspace, tabId);
    return this.deps.artifacts.appCapabilities.readGrants(tabId);
  }

  async setGrant(input: SetAppCapabilityRequest): Promise<SetAppCapabilityResult> {
    const started = Date.now();
    await requireAppTab(this.deps.workspace, input.tabId);
    const targetProvider = this.providers.get(input.capability);
    const normalizedConfig =
      input.config !== undefined && targetProvider?.parseConfig
        ? targetProvider.parseConfig(input.config)
        : input.config;
    const result = await this.deps.artifacts.appCapabilities.setGrant({
      tabId: input.tabId,
      capability: input.capability,
      enabled: input.enabled,
      ...(normalizedConfig !== undefined ? { config: normalizedConfig } : {}),
      ...(input.cascade !== undefined ? { cascade: input.cascade } : {}),
    });
    if (result.ok) {
      const affected = new Set<CapabilityId>([
        input.capability,
        ...result.autoEnabled,
        ...result.disabled,
      ]);
      for (const capabilityId of affected) {
        const provider = this.providers.get(capabilityId);
        const grant = result.snapshot.grants[capabilityId];
        await provider?.onGrantChanged?.({
          tabId: input.tabId,
          enabled: grant.enabled,
          config: grant.config,
        });
      }
      const logArgs: Record<string, unknown> = {
        enabled: input.enabled,
        cascade: Boolean(input.cascade),
        ...(normalizedConfig !== undefined && targetProvider?.summarizeConfig
          ? targetProvider.summarizeConfig(result.snapshot.grants[input.capability].config)
          : {}),
      };
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: input.capability,
        method:
          Boolean(targetProvider?.parseConfig) && input.enabled && normalizedConfig !== undefined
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
      this.sendToRenderer("scope:app-capabilities-changed", {
        tabId: input.tabId,
        snapshot: result.snapshot,
      });
    }
    return result;
  }

  async readLog(tabId: string, limit?: number): Promise<AppCapabilityLogEntry[]> {
    await requireAppTab(this.deps.workspace, tabId);
    return this.deps.artifacts.appCapabilities.readLog(tabId, limit);
  }

  personVfsSnapshot(tabId: string): Promise<AppVfsPersonResult<VfsSnapshot>> {
    return this.personVfs.snapshot(tabId);
  }

  personVfsRecentDeletes(tabId: string): Promise<AppVfsPersonResult<VfsDeletedEntry[]>> {
    return this.personVfs.recentDeletes(tabId);
  }

  personVfsRead(input: AppVfsReadRequest): Promise<AppVfsPersonResult<VfsReadResult>> {
    return this.personVfs.read(input);
  }

  personVfsHistory(input: AppVfsHistoryRequest): Promise<AppVfsPersonResult<VfsRevision[]>> {
    return this.personVfs.history(input);
  }

  personVfsApply(input: AppVfsApplyRequest): Promise<AppVfsPersonResult<VfsApplyResult>> {
    return this.personVfs.apply(input);
  }

  personVfsExport(input: AppVfsExportRequest): Promise<AppVfsExportResult> {
    return this.personVfs.exportFile(input);
  }

  async registerFrame(input: RegisterAppFrameRequest): Promise<void> {
    await requireAppTab(this.deps.workspace, input.tabId);
    for (const provider of this.providers.values()) {
      await provider.validateFrame?.(input.tabId, input.windowId);
    }
    const frameName = appFrameName(input.tabId, input.channel);
    const target = this.frameTracker.findSrcdocFrame(frameName);
    if (!target) {
      throw new Error("The app document frame is not ready.");
    }
    for (const [id, existing] of this.frames) {
      if (
        existing.tabId === input.tabId &&
        (existing.channel === input.channel || existing.windowId === input.windowId)
      ) {
        this.frames.delete(id);
        if (existing.channel !== input.channel) {
          this.notifyFrameRemoved(existing.tabId, existing.channel, existing.windowId, {
            replaced: true,
          });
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
    this.liveDrive.clearFrame(input.tabId, input.channel, input.windowId);
    const removedWindowIds = new Set<string>();
    if (input.windowId) {
      removedWindowIds.add(input.windowId);
    }
    for (const [id, existing] of this.frames) {
      if (existing.tabId === input.tabId && existing.channel === input.channel) {
        this.frames.delete(id);
        removedWindowIds.add(existing.windowId);
      }
    }
    if (removedWindowIds.size === 0) {
      this.notifyFrameRemoved(input.tabId, input.channel, "");
    } else {
      for (const windowId of removedWindowIds) {
        this.notifyFrameRemoved(input.tabId, input.channel, windowId);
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
    return this.abortAiRunHandler(input);
  }

  confirmExternalLink(input: ConfirmAppCapabilityRequest): Promise<InvokeAppCapabilityResult> {
    return this.confirmExternalLinkHandler(input);
  }

  stopDrive(tabId: string): boolean {
    let providerStopped = false;
    for (const provider of this.providers.values()) {
      if (provider.stopForTab?.(tabId)) {
        providerStopped = true;
      }
    }
    const driveStopped = this.liveDrive.stop(tabId, "Stopped by person.");
    return driveStopped || providerStopped;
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

  listApps(): Promise<AppSummary[]> {
    return this.appsCommand.listApps();
  }

  listAppTools(tabId: string): Promise<Extract<AppsReply, { type: "tools" }>> {
    return this.appsCommand.listAppTools(tabId);
  }

  async driveApp(
    input: Omit<LiveDriveExecuteInput, "availableScreens">,
  ): Promise<LiveDriveExecuteResult> {
    const { cardId } = await requireAppTab(this.deps.workspace, input.tabId).catch(() => {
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

  /**
   * Unified main-process app VFS tool pipeline shared across `ai.run` (`block-all`)
   * and CLI/HTTP `/v1/apps` (`block-live-writes`). Returns typed results without JSON round-trips.
   */
  async callAppTool(input: {
    readonly tabId: string;
    readonly cardId?: string;
    readonly actor: VfsAuthor;
    readonly tool: string;
    readonly input: Record<string, unknown>;
    readonly causeId?: string | null;
    readonly pausePolicy: VfsPausePolicy;
  }): Promise<VfsToolExecutionResult> {
    return executeAppVfsOperation({
      artifacts: this.deps.artifacts,
      tabId: input.tabId,
      actor: input.actor,
      op: input.tool,
      input: input.input,
      causeId: input.causeId ?? null,
      pausePolicy: input.pausePolicy,
      checkPaused: () =>
        checkAppVfsPauseReason(this.deps.workspace, this.deps.artifacts, input.tabId, input.cardId),
    });
  }

  handleAppsCommand(command: AppsCommand, signal?: AbortSignal): Promise<AppsReply> {
    return this.appsCommand.handleCommand(command, signal);
  }

  setAgentTurn(input: AppAgentTurnUpdate): void {
    this.agentTurns.set(input);
  }

  private resolveInvokeContext(
    input: InvokeAppCapabilityRequest,
    provider: CapabilityProvider | undefined,
  ): { readonly actor: string; readonly causeId: string | null; readonly agentTurn: boolean } {
    const activeDrive = this.liveDrive.activeForTab(input.tabId);
    const activeRun = this.activeProviderRun(input.tabId);
    const turn = this.agentTurns.get(input.tabId);
    const verifiedCause =
      input.causeId &&
      ((activeDrive && input.causeId === activeDrive.causeId) ||
        (activeRun && input.causeId === activeRun.causeId))
        ? input.causeId
        : null;
    const causeId = verifiedCause ?? turn?.causeId ?? activeRun?.causeId ?? null;
    const actor =
      provider?.actorMode === "app-only" || activeDrive
        ? "app"
        : (turn?.actor ?? activeRun?.actor ?? "app");
    return { actor, causeId, agentTurn: Boolean(activeDrive || turn || activeRun) };
  }

  async invoke(input: InvokeAppCapabilityRequest): Promise<InvokeAppCapabilityResult> {
    const started = Date.now();
    const provider = this.providers.get(input.capability);
    const registeredSync = this.findRegisteredFrame(input.tabId, input.channel);
    if (!registeredSync) {
      return { ok: false, denied: true, error: "Unregistered app frame." };
    }

    // Reserve capacity synchronously before any `await` so concurrent calls cannot race.
    let release: (() => void) | undefined;
    let reservationContext: unknown;
    if (provider?.reserve) {
      const reservation = provider.reserve(input, registeredSync);
      if (!reservation.ok) {
        const ctx = this.resolveInvokeContext(input, provider);
        await this.recordLog({
          tabId: input.tabId,
          actor: reservation.log?.actor ?? ctx.actor,
          capability: input.capability,
          method: input.method,
          args:
            reservation.log?.args !== undefined
              ? reservation.log.args
              : summarizeArgsForProvider(provider, input.method, input.args),
          durationMs: Date.now() - started,
          status: reservation.denied ? "denied" : "error",
          detail: reservation.log?.detail ?? reservation.error,
          ...(reservation.log?.omitCauseId ? {} : { causeId: ctx.causeId }),
        }).catch(() => {});
        return {
          ok: false,
          ...(reservation.denied ? { denied: true } : {}),
          ...(reservation.code ? { code: reservation.code } : {}),
          error: reservation.error,
        };
      }
      release = reservation.release;
      reservationContext = reservation.context;
    }

    try {
      const { tab, cardId } = await requireAppTab(this.deps.workspace, input.tabId);
      const registered = provider?.checkGrantInProvider
        ? registeredSync
        : this.findRegisteredFrame(input.tabId, input.channel);
      if (!registered) {
        return { ok: false, denied: true, error: "Unregistered app frame." };
      }

      const ctx = this.resolveInvokeContext(input, provider);
      if (!provider?.checkGrantInProvider) {
        const enabled = await this.deps.artifacts.appCapabilities.isEnabled(
          input.tabId,
          input.capability,
        );
        if (!enabled) {
          const error = `Capability "${input.capability}" is turned off for this app.`;
          await this.recordLog({
            tabId: input.tabId,
            actor: ctx.actor,
            capability: input.capability,
            method: input.method,
            args: summarizeArgsForProvider(provider, input.method, input.args),
            durationMs: Date.now() - started,
            status: "denied",
            detail: error,
            causeId: ctx.causeId,
          });
          return { ok: false, denied: true, error };
        }
      }

      if (!provider?.invoke) {
        const error = `Unsupported capability invocation: ${String(input.capability)}`;
        await this.recordLog({
          tabId: input.tabId,
          actor: ctx.actor,
          capability: input.capability,
          method: input.method,
          args: summarizeArgsForProvider(provider, input.method, input.args),
          durationMs: Date.now() - started,
          status: "error",
          detail: error,
          causeId: ctx.causeId,
        });
        return { ok: false, error };
      }

      return await provider.invoke(input, {
        tab,
        cardId,
        frame: registered,
        started,
        actor: ctx.actor,
        causeId: ctx.causeId,
        agentTurn: ctx.agentTurn,
        reservationContext,
      });
    } finally {
      release?.();
    }
  }

  hiddenTabs(ids: readonly string[]): void {
    for (const id of ids) {
      if (this.activeTabId === id) this.activeTabId = null;
      for (const provider of this.providers.values()) {
        provider.onTabHidden?.(id);
      }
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
    for (const id of ids) {
      for (const provider of this.providers.values()) {
        provider.onTabRemoved?.(id);
      }
      this.liveDrive.clearTab(id);
      this.failureLogLimiter.clear(id);
      for (const cap of CAPABILITIES) {
        this.okLogLimiter.clear(`${id}:${cap.id}`);
      }
    }
    this.agentTurns.clearTabs(ids);
    this.frameTracker.prune();
  }

  dispose(): void {
    this.stopTurnEndWatch();
    this.stopSettingsWatch();
    for (const provider of this.providers.values()) {
      provider.dispose?.();
    }
    this.liveDrive.dispose();
    this.stopLogWatch();
    this.navWatcher.dispose();
    this.frameTracker.dispose();
    this.frames.clear();
    this.agentTurns.clear();
    this.failureLogLimiter.clearAll();
    this.okLogLimiter.clearAll();
  }
}
