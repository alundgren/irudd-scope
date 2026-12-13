import { randomUUID } from "node:crypto";
import { shell, type BrowserWindow } from "electron";
import { Schema } from "effect";
import { APP_TAB_TYPE } from "../canvas-records/contract.ts";
import { sanitizeUrlForLog } from "../library/app-capability-store.ts";
import type { ArtifactStore } from "../library/store.ts";
import { prototypeParts } from "../prototype/assemble.ts";
import type { Tab, Workspace } from "../workspace/contract.ts";
import {
  APP_FRAME_PREFIX,
  appFrameName,
  type AppAgentTurnUpdate,
  type AppCapabilitiesSnapshot,
  type AppCapabilityLogEntry,
  type CapabilityLogStatus,
  type ConfirmAppCapabilityRequest,
  type InvokeAppCapabilityRequest,
  type InvokeAppCapabilityResult,
  type RegisterAppFrameRequest,
  type SetAppCapabilityRequest,
  type SetAppCapabilityResult,
  type UnregisterAppFrameRequest,
} from "./contract.ts";
import {
  createBurstRateLimiter,
  createDirectChildFrameTracker,
  createFrameNavigationWatcher,
  validateExternalUrl,
  type DirectChildFrameTracker,
} from "./external-links.ts";
import { CAPABILITIES } from "./registry.ts";
import { appWindowRequest, MAX_FLOATING_WINDOWS, windowJSON } from "./window-content.ts";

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
  readonly createdAt: number;
};

export type AppCapabilitiesServiceDeps = {
  readonly window: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly workspace: () => Promise<Workspace>;
  readonly openExternal?: (url: string) => Promise<void>;
};

export class AppCapabilitiesService {
  private readonly frames = new Map<number, RegisteredAppFrame>();
  private readonly openWindows = new Map<string, Set<string>>();
  private readonly agentTurns = new Map<string, ActiveAgentTurn>();
  private readonly confirmations = new Map<string, StoredConfirmation>();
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
  private readonly frameTracker: DirectChildFrameTracker;
  private readonly navWatcher: { dispose: () => void };
  private readonly openUrl: (url: string) => Promise<void>;

  constructor(private readonly deps: AppCapabilitiesServiceDeps) {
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
  }

  private logBlockedNavigation(tabId: string, rawUrl: string): void {
    const turn = this.agentTurns.get(tabId);
    void this.recordLog({
      tabId,
      actor: turn?.actor ?? "app",
      capability: "external-links",
      method: "navigate",
      args: { url: sanitizeUrlForLog(rawUrl) },
      durationMs: 0,
      status: "denied",
      detail: "Blocked unintercepted frame navigation.",
      causeId: turn?.causeId ?? null,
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
    const result = await this.deps.artifacts.appCapabilities.setGrant({
      tabId: input.tabId,
      capability: input.capability,
      enabled: input.enabled,
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.cascade !== undefined ? { cascade: input.cascade } : {}),
    });
    if (result.ok) {
      if (!result.snapshot.grants.windows.enabled) {
        this.clearFloatingWindows(input.tabId);
      }
      await this.deps.artifacts.appCapabilities.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: input.capability,
        method: input.enabled ? "grant" : "revoke",
        args: { enabled: input.enabled, cascade: Boolean(input.cascade) },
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
      if (existing.tabId === input.tabId && existing.channel === input.channel) {
        this.frames.delete(id);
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

  setAgentTurn(input: AppAgentTurnUpdate): void {
    if (input.active) {
      this.agentTurns.set(input.tabId, {
        causeId: input.causeId ?? null,
        actor: input.actor ?? "agent:chat",
      });
    } else {
      this.agentTurns.delete(input.tabId);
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
    const { cardId } = await this.requireAppTab(input.tabId);
    const registered = this.findRegisteredFrame(input.tabId, input.channel);
    if (!registered) {
      return { ok: false, denied: true, error: "Unregistered app frame." };
    }

    const turn = this.agentTurns.get(input.tabId);
    const causeId = input.causeId ?? turn?.causeId ?? null;
    const actor = turn?.actor ?? "app";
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
        args: input.args,
        durationMs: Date.now() - started,
        status: "denied",
        detail: error,
        causeId,
      });
      return { ok: false, denied: true, error };
    }

    if (input.capability === "external-links") {
      return this.invokeExternalLinks(input, { started, actor, causeId, agentTurn: Boolean(turn) });
    }
    return this.invokeWindows(input, {
      cardId,
      windowId: registered.windowId,
      started,
      actor,
      causeId,
    });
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

    // Option A policy: prompt the person only when an agent turn or cause is active.
    if (meta.agentTurn || meta.causeId !== null) {
      this.pruneExpiredConfirmations();
      const token = randomUUID();
      this.confirmations.set(token, {
        tabId: input.tabId,
        channel: input.channel,
        url: parsed.href,
        causeId: meta.causeId,
        createdAt: Date.now(),
      });
      return {
        ok: false,
        needsConfirmation: true,
        confirmation: { token, url: parsed.href, causeId: meta.causeId },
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

  cancelTabs(ids: readonly string[]): void {
    const removed = new Set(ids);
    for (const [nodeId, frame] of this.frames) {
      if (removed.has(frame.tabId)) this.frames.delete(nodeId);
    }
    for (const [token, confirmation] of this.confirmations) {
      if (removed.has(confirmation.tabId)) this.confirmations.delete(token);
    }
    for (const id of ids) {
      this.openWindows.delete(id);
      this.agentTurns.delete(id);
      this.linkLimiter.clear(id);
      this.failureLogLimiter.clear(id);
      for (const cap of CAPABILITIES) {
        this.okLogLimiter.clear(`${id}:${cap.id}`);
      }
    }
    this.frameTracker.prune();
  }

  dispose(): void {
    this.navWatcher.dispose();
    this.frameTracker.dispose();
    this.frames.clear();
    this.openWindows.clear();
    this.agentTurns.clear();
    this.confirmations.clear();
    this.linkLimiter.clearAll();
    this.failureLogLimiter.clearAll();
    this.okLogLimiter.clearAll();
  }
}
