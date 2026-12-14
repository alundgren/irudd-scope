import {
  appFrameName,
  type AppCapabilitiesSnapshot,
  type AppDriveActiveState,
  type AppEvent,
  type AppLiveDriveTraceEntry,
  type InvokeAppCapabilityResult,
  type PendingDriveConfirmation,
  type PendingLinkConfirmation,
} from "../../capabilities/contract.ts";
import {
  inspectExternalLinkUrl,
  matchesAllowedDomain,
  readExternalLinksConfig,
  type ParsedExternalLinkDisplay,
} from "../../capabilities/external-links-config.ts";
import {
  CAPABILITIES,
  defaultCapabilityGrants,
  isCapabilityId,
} from "../../capabilities/registry.ts";
import { MAX_VFS_BATCH_BYTES } from "../../capabilities/vfs/paths.ts";
import {
  boundDriveResultValue,
  MAX_WEBMCP_REPORTED_TOOLS,
} from "../../capabilities/webmcp-contract.ts";
import {
  formatRuntimeErrorMessage,
  mergeDriveTraceEntries,
  parseUiSnapshotItems,
  type AppRuntimeError,
  type AppUiSnapshotItem,
} from "./debug-console-model.ts";
import { appIpc, hasAppBridge } from "./ipc-client.ts";

const RUNTIME_ERROR_LIMIT = 100;
const SNAPSHOT_TIMEOUT_MS = 5_000;
const MAX_DRIVE_CONFIRM_QUEUE = 20;
const MAX_DRIVE_CONFIRM_TEXT_CHARS = 300;
const MAX_DRIVE_CONFIRM_META_CHARS = 120;

function truncateConfirmText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

export { appFrameName };

export type AppFloatingWindow = {
  readonly id: string;
  readonly openerId: string;
  readonly screen: string;
  readonly title: string;
  readonly context: unknown;
  readonly channel: string;
  readonly frameName: string;
  readonly z: number;
};

export type AppLinkPreview = ParsedExternalLinkDisplay & {
  readonly outsideAllowlist: boolean;
};

export type AppFrameSessionSnapshot = {
  readonly capabilities: AppCapabilitiesSnapshot | null;
  readonly windows: readonly AppFloatingWindow[];
  readonly linkToast: string;
  readonly linkPreview: AppLinkPreview | null;
  readonly runtimeErrors: readonly AppRuntimeError[];
  readonly activeDrive: AppDriveActiveState | null;
  readonly driveConfirmation: PendingDriveConfirmation | null;
  readonly driveTrace: readonly AppLiveDriveTraceEntry[];
  readonly driveCompleteVersion: number;
  readonly mainFrameReadyVersion: number;
  readonly confirmation: PendingLinkConfirmation | null;
};

type LinkPreviewState = {
  readonly channel: string;
  readonly preview: AppLinkPreview;
};

type ConfirmationPrompt = PendingLinkConfirmation & {
  readonly resolve: (result: InvokeAppCapabilityResult) => void;
};

type FrameEntry = {
  readonly windowId: string;
  readonly channel: string;
  readonly frameName: string;
  element: HTMLIFrameElement | null;
  registration?: Promise<void>;
  latestWebMcpTools?: { uiTools: unknown[]; appTools: unknown[] };
};

type PendingSnapshotRequest = {
  readonly resolve: (items: AppUiSnapshotItem[]) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

export function grantBooleanMap(snapshot: AppCapabilitiesSnapshot | null): Record<string, boolean> {
  if (!snapshot) return defaultCapabilityGrants();
  const result: Record<string, boolean> = {};
  for (const def of CAPABILITIES) {
    result[def.id] = snapshot.grants[def.id]?.enabled ?? def.defaultOn;
  }
  return result;
}

function postReply(
  entry: FrameEntry,
  id: string,
  payload:
    | { ok: true; result: unknown }
    | { ok: false; error: string; code?: string; path?: string },
) {
  entry.element?.contentWindow?.postMessage(
    { type: "scope:capability-result", channel: entry.channel, id, ...payload },
    "*",
  );
}

function postGrants(entry: FrameEntry, grants: Record<string, boolean>) {
  entry.element?.contentWindow?.postMessage(
    { type: "scope:capability-grants", channel: entry.channel, grants },
    "*",
  );
}

/**
 * Plain non-React session controller for one mounted `app` tab. Owns the single `window`
 * `postMessage` listener for both prototype lifecycle (`prototype:ready`, `prototype:navigate`,
 * `prototype:error`, `prototype:result`) and app capability / live-drive / link-preview messages,
 * floating window tracking, and active-tab reporting to main.
 */
export class AppFrameSession {
  readonly tabId: string;

  private readonly listeners = new Set<() => void>();
  private readonly frames = new Map<string, FrameEntry>();
  private readonly pendingSnapshots = new Map<string, PendingSnapshotRequest>();

  private capabilities: AppCapabilitiesSnapshot | null = null;
  private windows: AppFloatingWindow[] = [];
  private linkToast = "";
  private linkPreviewState: LinkPreviewState | null = null;
  private confirmations: ConfirmationPrompt[] = [];
  private driveConfirmations: PendingDriveConfirmation[] = [];
  private activeDrive: AppDriveActiveState | null = null;
  private driveTrace: AppLiveDriveTraceEntry[] = [];
  private driveCompleteVersion = 0;
  private runtimeErrors: AppRuntimeError[] = [];
  private mainFrameReadyVersion = 0;
  private mainFrameReady = false;
  private zCounter = 20;

  private toastTimer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribeEvents: (() => void) | null = null;
  private started = false;
  private startGeneration = 0;
  private activeState: boolean | null = null;
  private getMainFrameElement: () => HTMLIFrameElement | null = () => null;
  private onScreenChange: ((screen: string) => void) | undefined;

  private snapshot: AppFrameSessionSnapshot;

  constructor(tabId: string) {
    this.tabId = tabId;
    this.snapshot = this.buildSnapshot();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): AppFrameSessionSnapshot => this.snapshot;

  setOnScreenChange(listener: ((screen: string) => void) | undefined): void {
    this.onScreenChange = listener;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const gen = ++this.startGeneration;

    if (hasAppBridge()) {
      void appIpc
        .readCapabilities(this.tabId)
        .then((initial) => {
          if (this.started && this.startGeneration === gen) {
            this.applySnapshot(initial);
          }
        })
        .catch(() => {});
      void appIpc
        .readDriveTrace(this.tabId)
        .then((initial) => {
          if (this.started && this.startGeneration === gen && Array.isArray(initial)) {
            this.driveTrace = mergeDriveTraceEntries(this.driveTrace, initial);
            this.emit();
          }
        })
        .catch(() => {});
    }

    this.unsubscribeEvents = appIpc.subscribeEvents(this.handleAppEvent);
    window.addEventListener("message", this.handleMessage);
  }

  dispose(): void {
    this.started = false;
    this.startGeneration += 1;

    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
    window.removeEventListener("message", this.handleMessage);

    clearTimeout(this.toastTimer);
    this.toastTimer = undefined;

    this.rejectPendingSnapshots("App tab closed.");

    if (this.confirmations.length > 0) {
      const pending = this.confirmations;
      this.confirmations = [];
      for (const item of pending) {
        item.resolve({ ok: false, denied: true, error: "Opening external link was denied." });
      }
    }

    this.driveConfirmations = [];
    this.closeAllWindows(false);

    const mainEntry = this.frames.get("main");
    if (mainEntry) {
      this.frames.delete("main");
      this.mainFrameReady = false;
      if (hasAppBridge()) {
        void appIpc
          .unregisterFrame({ tabId: this.tabId, channel: mainEntry.channel })
          .catch(() => {});
      }
    }

    if (this.activeState === true) {
      this.activeState = false;
      if (hasAppBridge()) {
        void appIpc.setTabActive({ tabId: this.tabId, active: false }).catch(() => {});
      }
    }
  }

  setActive(active: boolean): void {
    if (this.activeState === active) return;
    this.activeState = active;
    if (!hasAppBridge()) return;
    void appIpc.setTabActive({ tabId: this.tabId, active }).catch(() => {});
  }

  mountMainFrame(channel: string, getElement: () => HTMLIFrameElement | null): void {
    this.getMainFrameElement = getElement;
    const prev = this.frames.get("main");
    if (prev && prev.channel === channel) {
      prev.element = getElement();
      return;
    }
    if (prev) {
      this.unmountMainFrame(prev.channel);
    }
    const entry: FrameEntry = {
      windowId: "main",
      channel,
      frameName: appFrameName(this.tabId, channel),
      element: getElement(),
    };
    this.frames.set("main", entry);
    this.mainFrameReady = false;
    let changed = false;
    if (this.linkPreviewState !== null) {
      this.linkPreviewState = null;
      changed = true;
    }
    if (this.runtimeErrors.length > 0) {
      this.runtimeErrors = [];
      changed = true;
    }
    if (changed) this.emit();
  }

  unmountMainFrame(channel?: string, options: { closeWindows?: boolean } = {}): void {
    const entry = this.frames.get("main");
    let changed = false;

    if (options.closeWindows) {
      if (this.windows.length > 0) {
        this.closeAllWindows(false);
        changed = true;
      }
    }

    if (entry && (channel === undefined || entry.channel === channel)) {
      this.frames.delete("main");
      this.mainFrameReady = false;
      if (this.linkPreviewState?.channel === entry.channel) {
        this.linkPreviewState = null;
        changed = true;
      }
      this.rejectPendingSnapshots("App frame reloaded.");
      if (hasAppBridge()) {
        void appIpc.unregisterFrame({ tabId: this.tabId, channel: entry.channel }).catch(() => {});
      }
    } else if (channel !== undefined && this.linkPreviewState?.channel === channel) {
      this.linkPreviewState = null;
      changed = true;
    }

    if (changed) this.emit();
  }

  readonly onMainFrameLoad = (): void => {
    const entry = this.frames.get("main");
    if (!entry) return;
    entry.element = this.getMainFrameElement();
    if (this.linkPreviewState?.channel === entry.channel) {
      this.linkPreviewState = null;
      this.emit();
    }
    postGrants(entry, grantBooleanMap(this.capabilities));
    void this.ensureRegistered(entry);
  };

  readonly attachWindowFrame = (windowId: string, element: HTMLIFrameElement | null): void => {
    const entry = this.frames.get(windowId);
    if (!entry || entry.element === element) return;
    entry.element = element;
    entry.registration = undefined;
    if (element) {
      element.addEventListener(
        "load",
        () => {
          if (entry.element !== element) return;
          postGrants(entry, grantBooleanMap(this.capabilities));
          void this.ensureRegistered(entry);
        },
        { once: true },
      );
    }
  };

  readonly focusWindow = (windowId: string): void => {
    if (!this.windows.some((entry) => entry.id === windowId)) return;
    const z = ++this.zCounter;
    this.windows = this.windows.map((entry) => (entry.id === windowId ? { ...entry, z } : entry));
    this.emit();
  };

  readonly closeWindow = (windowId: string): void => {
    if (windowId === "main") return;
    const entry = this.frames.get(windowId);
    this.frames.delete(windowId);
    let changed = false;
    if (entry) {
      if (this.linkPreviewState?.channel === entry.channel) {
        this.linkPreviewState = null;
        changed = true;
      }
      if (hasAppBridge()) {
        void appIpc
          .unregisterFrame({ tabId: this.tabId, channel: entry.channel, windowId: entry.windowId })
          .catch(() => {});
      }
    }
    const nextWindows = this.windows.filter((item) => item.id !== windowId);
    if (nextWindows.length !== this.windows.length) {
      this.windows = nextWindows;
      changed = true;
    }
    if (changed) this.emit();
  };

  readonly applySnapshot = (next: AppCapabilitiesSnapshot): void => {
    this.capabilities = next;
    const grants = grantBooleanMap(next);
    for (const entry of this.frames.values()) postGrants(entry, grants);
    if (!next.grants.windows.enabled) {
      this.closeAllWindows(false);
    }
    if (!next.grants["external-links"].enabled) {
      this.linkPreviewState = null;
    } else if (this.linkPreviewState) {
      const linkCfg = readExternalLinksConfig(next.grants["external-links"].config);
      let hostname = "";
      try {
        hostname = new URL(this.linkPreviewState.preview.href).hostname;
      } catch {
        this.linkPreviewState = null;
      }
      if (this.linkPreviewState) {
        const outsideAllowlist =
          linkCfg.allowedDomains.length > 0 &&
          !matchesAllowedDomain(hostname, linkCfg.allowedDomains);
        if (this.linkPreviewState.preview.outsideAllowlist !== outsideAllowlist) {
          this.linkPreviewState = {
            ...this.linkPreviewState,
            preview: { ...this.linkPreviewState.preview, outsideAllowlist },
          };
        }
      }
    }
    this.emit();
  };

  readonly dismissLinkToast = (): void => {
    clearTimeout(this.toastTimer);
    this.toastTimer = undefined;
    if (this.linkToast !== "") {
      this.linkToast = "";
      this.emit();
    }
  };

  readonly clearRuntimeErrors = (): void => {
    if (this.runtimeErrors.length === 0) return;
    this.runtimeErrors = [];
    this.emit();
  };

  readonly clearDriveTrace = (): void => {
    if (this.driveTrace.length > 0) {
      this.driveTrace = [];
      this.emit();
    }
    if (!hasAppBridge()) return;
    void appIpc.clearDriveTrace(this.tabId).catch(() => {});
  };

  readonly stopDrive = (): void => {
    if (!hasAppBridge()) return;
    void appIpc.stopDrive(this.tabId).catch(() => {});
  };

  readonly resolveDriveConfirmation = (id: string, allow: boolean): void => {
    const index = this.driveConfirmations.findIndex((item) => item.id === id);
    if (index === -1) return;
    const prompt = this.driveConfirmations[index]!;
    const nextQueue = [
      ...this.driveConfirmations.slice(0, index),
      ...this.driveConfirmations.slice(index + 1),
    ];
    this.driveConfirmations = nextQueue;
    this.emit();
    if (nextQueue.length === 0 && hasAppBridge()) {
      void appIpc
        .setDriveConfirmState({
          tabId: this.tabId,
          driveId: prompt.driveId,
          channel: prompt.channel,
          pending: false,
        })
        .catch(() => {});
    }
    const entry = this.frames.get(prompt.windowId);
    if (entry && entry.channel === prompt.channel) {
      entry.element?.contentWindow?.postMessage(
        { type: "scope:drive-confirm-result", channel: entry.channel, id: prompt.id, allow },
        "*",
      );
    }
  };

  readonly requestSnapshot = (): Promise<AppUiSnapshotItem[]> => {
    const mainEntry = this.frames.get("main");
    if (mainEntry && !mainEntry.element) {
      mainEntry.element = this.getMainFrameElement();
    }
    const target = mainEntry?.element?.contentWindow;
    if (!mainEntry || !target) {
      return Promise.reject(new Error("The app frame is not ready yet."));
    }
    return new Promise<AppUiSnapshotItem[]>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingSnapshots.delete(id);
        reject(new Error("Timed out waiting for UI snapshot from the app frame."));
      }, SNAPSHOT_TIMEOUT_MS);
      this.pendingSnapshots.set(id, { resolve, reject, timer });
      target.postMessage({ type: "prototype:snapshot", id, channel: mainEntry.channel }, "*");
    });
  };

  readonly resolveConfirmation = async (token: string, allow: boolean): Promise<void> => {
    const index = this.confirmations.findIndex((item) => item.token === token);
    if (index === -1) return;
    const activePrompt = this.confirmations[index]!;
    this.confirmations = [
      ...this.confirmations.slice(0, index),
      ...this.confirmations.slice(index + 1),
    ];
    this.emit();
    try {
      const finalResult = await appIpc.confirmCapability({
        tabId: this.tabId,
        token: activePrompt.token,
        allow,
      });
      activePrompt.resolve(finalResult);
    } catch (error) {
      activePrompt.resolve({
        ok: false,
        error: error instanceof Error ? error.message : "Could not resolve confirmation.",
      });
    }
  };

  /**
   * Navigates the live main iframe via `prototype:screen` when the frame runtime is ready.
   * Returns `false` if the frame is not ready yet so the caller can fall back to reloading.
   */
  readonly navigateScreen = (name: string): boolean => {
    const mainEntry = this.frames.get("main");
    if (!this.mainFrameReady || !mainEntry) return false;
    if (!mainEntry.element) mainEntry.element = this.getMainFrameElement();
    const target = mainEntry.element?.contentWindow;
    if (!target) return false;
    target.postMessage(
      {
        type: "prototype:screen",
        id: crypto.randomUUID(),
        input: name,
        channel: mainEntry.channel,
      },
      "*",
    );
    return true;
  };

  private buildSnapshot(): AppFrameSessionSnapshot {
    const headConfirmation = this.confirmations[0];
    return {
      capabilities: this.capabilities,
      windows: this.windows,
      linkToast: this.linkToast,
      linkPreview: this.linkPreviewState?.preview ?? null,
      runtimeErrors: this.runtimeErrors,
      activeDrive: this.activeDrive,
      driveConfirmation: this.driveConfirmations[0] ?? null,
      driveTrace: this.driveTrace,
      driveCompleteVersion: this.driveCompleteVersion,
      mainFrameReadyVersion: this.mainFrameReadyVersion,
      confirmation: headConfirmation
        ? {
            token: headConfirmation.token,
            url: headConfirmation.url,
            causeId: headConfirmation.causeId,
            reason: headConfirmation.reason,
            policy: headConfirmation.policy,
            outsideAllowlist: headConfirmation.outsideAllowlist,
            host: headConfirmation.host,
          }
        : null,
    };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private showLinkToast(url: string): void {
    clearTimeout(this.toastTimer);
    this.linkToast = `Opened ${url}`;
    this.emit();
    this.toastTimer = setTimeout(() => {
      this.toastTimer = undefined;
      if (this.linkToast !== "") {
        this.linkToast = "";
        this.emit();
      }
    }, 4_000);
  }

  private closeAllWindows(shouldEmit = true): void {
    if (this.windows.length === 0) return;
    for (const win of this.windows) {
      this.frames.delete(win.id);
      if (hasAppBridge()) {
        void appIpc
          .unregisterFrame({ tabId: this.tabId, channel: win.channel, windowId: win.id })
          .catch(() => {});
      }
    }
    this.windows = [];
    if (shouldEmit) this.emit();
  }

  private rejectPendingSnapshots(message: string): void {
    for (const pending of this.pendingSnapshots.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.pendingSnapshots.clear();
  }

  private ensureRegistered(entry: FrameEntry): Promise<void> {
    if (entry.registration) return entry.registration;
    const promise = appIpc
      .registerFrame({
        tabId: this.tabId,
        channel: entry.channel,
        windowId: entry.windowId,
      })
      .then(() => {
        if (entry.latestWebMcpTools) {
          return appIpc
            .reportWebMcpTools({
              tabId: this.tabId,
              channel: entry.channel,
              uiTools: entry.latestWebMcpTools.uiTools,
              appTools: entry.latestWebMcpTools.appTools,
            })
            .catch(() => {});
        }
      })
      .catch(() => {
        if (entry.registration === promise) entry.registration = undefined;
      });
    entry.registration = promise;
    return promise;
  }

  private requestConfirmation(
    pending: PendingLinkConfirmation,
  ): Promise<InvokeAppCapabilityResult> {
    return new Promise<InvokeAppCapabilityResult>((resolve) => {
      const entry: ConfirmationPrompt = { ...pending, resolve };
      this.confirmations = [...this.confirmations, entry];
      this.emit();
    });
  }

  private applyCapabilitySuccess(
    entry: FrameEntry,
    capability: string,
    method: string,
    result: unknown,
  ): unknown {
    if (capability === "external-links" && method === "open") {
      const openedUrl = (result as { url?: string } | null)?.url;
      if (openedUrl) this.showLinkToast(openedUrl);
      return result;
    }
    if (capability === "windows" && method === "open") {
      const opened = result as { id: string; screen: string; title: string; context: unknown };
      const winChannel = crypto.randomUUID();
      const winFrameName = appFrameName(this.tabId, winChannel);
      this.frames.set(opened.id, {
        windowId: opened.id,
        channel: winChannel,
        frameName: winFrameName,
        element: null,
      });
      this.windows = [
        ...this.windows,
        {
          id: opened.id,
          openerId: entry.windowId,
          screen: opened.screen,
          title: opened.title,
          context: opened.context,
          channel: winChannel,
          frameName: winFrameName,
          z: ++this.zCounter,
        },
      ];
      this.emit();
      return { id: opened.id };
    }
    if (capability === "windows" && method === "close") {
      const targetId = (result as { id?: string | null } | null)?.id ?? entry.windowId;
      if (targetId && targetId !== "main") this.closeWindow(targetId);
      return null;
    }
    if (capability === "windows" && method === "broadcast") {
      for (const target of this.frames.values()) {
        target.element?.contentWindow?.postMessage(
          {
            type: "scope:window-message",
            channel: target.channel,
            message: { senderId: entry.windowId, value: result },
          },
          "*",
        );
      }
      return null;
    }
    return result;
  }

  private async handleCapabilityCall(
    entry: FrameEntry,
    callId: string,
    capability: string,
    method: string,
    args: unknown,
    causeId?: string,
  ): Promise<void> {
    if (!isCapabilityId(capability)) {
      postReply(entry, callId, { ok: false, error: `Unknown capability: ${capability}` });
      return;
    }
    if (
      capability === "vfs" &&
      method === "apply" &&
      args &&
      typeof args === "object" &&
      !Array.isArray(args)
    ) {
      const rawOps = (args as { ops?: unknown }).ops;
      if (Array.isArray(rawOps)) {
        let totalBytes = 0;
        for (const item of rawOps) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const bytes = (item as { bytes?: unknown }).bytes;
          if (ArrayBuffer.isView(bytes)) totalBytes += bytes.byteLength;
          else if (bytes instanceof ArrayBuffer) totalBytes += bytes.byteLength;
          if (totalBytes > MAX_VFS_BATCH_BYTES) {
            postReply(entry, callId, {
              ok: false,
              code: "FileTooLarge",
              path: "/",
              error: `Batch payload (${totalBytes} bytes) exceeds max batch size of ${MAX_VFS_BATCH_BYTES} bytes.`,
            });
            return;
          }
        }
      }
    }
    await this.ensureRegistered(entry);
    let response: InvokeAppCapabilityResult;
    try {
      response = await appIpc.invokeCapability({
        tabId: this.tabId,
        channel: entry.channel,
        capability,
        method,
        args,
        ...(causeId ? { causeId } : {}),
      });
    } catch (error) {
      postReply(entry, callId, {
        ok: false,
        error: error instanceof Error ? error.message : "Capability call failed.",
      });
      return;
    }
    if ("needsConfirmation" in response && response.needsConfirmation) {
      response = await this.requestConfirmation(response.confirmation);
    }
    if (!response.ok) {
      const message = "error" in response ? response.error : "Capability call was denied.";
      postReply(entry, callId, {
        ok: false,
        error: message,
        ...("code" in response && response.code ? { code: response.code } : {}),
        ...("path" in response && response.path !== undefined ? { path: response.path } : {}),
      });
      return;
    }
    const replyResult = this.applyCapabilitySuccess(entry, capability, method, response.result);
    postReply(entry, callId, { ok: true, result: replyResult });
  }

  private findFrameForMessage(
    source: MessageEventSource | null,
    channel: string,
  ): FrameEntry | undefined {
    for (const candidate of this.frames.values()) {
      if (candidate.windowId === "main" && !candidate.element) {
        candidate.element = this.getMainFrameElement();
      }
      if (candidate.element?.contentWindow === source && candidate.channel === channel) {
        return candidate;
      }
    }
    return undefined;
  }

  private clearLinkPreviewForChannel(channel: string): void {
    if (this.linkPreviewState?.channel === channel) {
      this.linkPreviewState = null;
      this.emit();
    }
  }

  private handleLinkPreviewMessage(entry: FrameEntry, data: Record<string, unknown>): void {
    if (!this.capabilities?.grants["external-links"].enabled) {
      this.clearLinkPreviewForChannel(entry.channel);
      return;
    }
    if (data.href === null || data.href === "" || typeof data.href !== "string") {
      this.clearLinkPreviewForChannel(entry.channel);
      return;
    }
    const inspected = inspectExternalLinkUrl(data.href);
    if (!inspected) {
      this.clearLinkPreviewForChannel(entry.channel);
      return;
    }
    const linkCfg = readExternalLinksConfig(this.capabilities.grants["external-links"].config);
    let hostname = "";
    try {
      hostname = new URL(inspected.href).hostname;
    } catch {
      this.clearLinkPreviewForChannel(entry.channel);
      return;
    }
    const outsideAllowlist =
      linkCfg.allowedDomains.length > 0 && !matchesAllowedDomain(hostname, linkCfg.allowedDomains);
    this.linkPreviewState = {
      channel: entry.channel,
      preview: { ...inspected, outsideAllowlist },
    };
    this.emit();
  }

  private handleDriveConfirmMessage(entry: FrameEntry, data: Record<string, unknown>): void {
    if (typeof data.id !== "string" || typeof data.confirm !== "string") return;
    const active = this.activeDrive;
    if (
      !active ||
      typeof data.driveId !== "string" ||
      data.driveId !== active.driveId ||
      entry.windowId !== active.windowId
    ) {
      return;
    }
    if (
      this.driveConfirmations.length >= MAX_DRIVE_CONFIRM_QUEUE ||
      this.driveConfirmations.some((item) => item.id === data.id)
    ) {
      return;
    }
    const wasEmpty = this.driveConfirmations.length === 0;
    const prompt: PendingDriveConfirmation = {
      id: data.id,
      driveId: active.driveId,
      windowId: entry.windowId,
      channel: entry.channel,
      causeId: typeof data.causeId === "string" ? data.causeId.slice(0, 128) : null,
      confirm: truncateConfirmText(data.confirm, MAX_DRIVE_CONFIRM_TEXT_CHARS),
      ref:
        typeof data.ref === "string"
          ? truncateConfirmText(data.ref, MAX_DRIVE_CONFIRM_META_CHARS)
          : "",
      component:
        typeof data.component === "string"
          ? truncateConfirmText(data.component, MAX_DRIVE_CONFIRM_META_CHARS)
          : "",
      ...(typeof data.label === "string"
        ? { label: truncateConfirmText(data.label, MAX_DRIVE_CONFIRM_META_CHARS) }
        : {}),
      action:
        typeof data.action === "string"
          ? truncateConfirmText(data.action, MAX_DRIVE_CONFIRM_META_CHARS)
          : "act",
    };
    this.driveConfirmations = [...this.driveConfirmations, prompt];
    this.emit();
    if (wasEmpty && hasAppBridge()) {
      void appIpc
        .setDriveConfirmState({
          tabId: this.tabId,
          driveId: active.driveId,
          channel: entry.channel,
          pending: true,
        })
        .catch(() => {});
    }
  }

  private readonly handleMessage = (event: MessageEvent): void => {
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || typeof data.channel !== "string") return;
    const entry = this.findFrameForMessage(event.source, data.channel);
    if (!entry) return;

    switch (data.type) {
      case "prototype:ready": {
        postGrants(entry, grantBooleanMap(this.capabilities));
        void this.ensureRegistered(entry);
        if (entry.windowId === "main") {
          this.mainFrameReady = true;
          this.mainFrameReadyVersion += 1;
          this.emit();
        }
        return;
      }
      case "prototype:navigate": {
        if (entry.windowId === "main" && typeof data.screen === "string") {
          this.onScreenChange?.(data.screen);
        }
        return;
      }
      case "prototype:error": {
        const winTitle =
          entry.windowId === "main"
            ? "Main frame"
            : (this.windows.find((w) => w.id === entry.windowId)?.title ??
              `Window ${entry.windowId.slice(0, 8)}`);
        const nextError: AppRuntimeError = {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          source: winTitle,
          message: formatRuntimeErrorMessage(data.message),
        };
        this.runtimeErrors = [...this.runtimeErrors, nextError].slice(-RUNTIME_ERROR_LIMIT);
        this.emit();
        return;
      }
      case "prototype:result": {
        if (typeof data.id !== "string") return;
        const pending = this.pendingSnapshots.get(data.id);
        if (!pending) return;
        this.pendingSnapshots.delete(data.id);
        clearTimeout(pending.timer);
        if (data.ok === true) {
          pending.resolve(parseUiSnapshotItems(data.result));
        } else {
          pending.reject(
            new Error(typeof data.error === "string" ? data.error : "UI snapshot request failed."),
          );
        }
        return;
      }
      case "scope:window-focus": {
        this.focusWindow(entry.windowId);
        return;
      }
      case "scope:link-preview": {
        this.handleLinkPreviewMessage(entry, data);
        return;
      }
      case "scope:webmcp-tools": {
        const uiTools = Array.isArray(data.uiTools)
          ? data.uiTools.slice(0, MAX_WEBMCP_REPORTED_TOOLS)
          : [];
        const appTools = Array.isArray(data.appTools)
          ? data.appTools.slice(0, MAX_WEBMCP_REPORTED_TOOLS)
          : [];
        entry.latestWebMcpTools = { uiTools, appTools };
        void this.ensureRegistered(entry)
          .then(() =>
            appIpc.reportWebMcpTools({
              tabId: this.tabId,
              channel: entry.channel,
              uiTools,
              appTools,
            }),
          )
          .catch(() => {});
        return;
      }
      case "scope:drive-result": {
        if (typeof data.driveId !== "string") return;
        const ok = Boolean(data.ok);
        const boundedResult = ok ? boundDriveResultValue(data.result) : undefined;
        if (hasAppBridge()) {
          void appIpc
            .sendDriveResult({
              tabId: this.tabId,
              driveId: data.driveId,
              channel: entry.channel,
              ok,
              ...(ok
                ? { result: boundedResult }
                : {
                    error:
                      typeof data.error === "string"
                        ? data.error.slice(0, 2000)
                        : "Live drive failed.",
                  }),
            })
            .catch(() => {});
        }
        return;
      }
      case "scope:drive-confirm": {
        this.handleDriveConfirmMessage(entry, data);
        return;
      }
      case "scope:drive-confirm-cancel": {
        if (typeof data.id !== "string") return;
        const removed = this.driveConfirmations.find(
          (item) => item.id === data.id && item.channel === entry.channel,
        );
        if (!removed) return;
        const nextQueue = this.driveConfirmations.filter((item) => item.id !== data.id);
        this.driveConfirmations = nextQueue;
        this.emit();
        if (nextQueue.length === 0 && hasAppBridge()) {
          void appIpc
            .setDriveConfirmState({
              tabId: this.tabId,
              driveId: removed.driveId,
              channel: removed.channel,
              pending: false,
            })
            .catch(() => {});
        }
        return;
      }
      case "scope:ai-abort": {
        if (typeof data.runId !== "string") return;
        if (hasAppBridge()) {
          void appIpc
            .abortAiRun({
              tabId: this.tabId,
              channel: entry.channel,
              runId: data.runId,
            })
            .catch(() => {});
        }
        return;
      }
      case "scope:capability-call": {
        if (
          typeof data.id === "string" &&
          typeof data.capability === "string" &&
          typeof data.method === "string"
        ) {
          const causeId =
            typeof data.causeId === "string" &&
            data.causeId.length > 0 &&
            data.causeId.length <= 128
              ? data.causeId
              : undefined;
          void this.handleCapabilityCall(
            entry,
            data.id,
            data.capability,
            data.method,
            data.args,
            causeId,
          );
        }
        return;
      }
    }
  };

  private readonly handleAppEvent = (event: AppEvent): void => {
    switch (event.type) {
      case "capabilities-changed": {
        if (event.tabId === this.tabId) this.applySnapshot(event.snapshot);
        return;
      }
      case "vfs-changed": {
        if (event.tabId !== this.tabId) return;
        if (!this.capabilities?.grants.vfs.enabled) return;
        for (const entry of this.frames.values()) {
          entry.element?.contentWindow?.postMessage(
            { type: "scope:vfs-change", channel: entry.channel, event: event.event },
            "*",
          );
        }
        return;
      }
      case "github-workspace-changed": {
        if (event.tabId !== this.tabId) return;
        if (!this.capabilities?.grants["github-workspace"].enabled) return;
        for (const entry of this.frames.values()) {
          entry.element?.contentWindow?.postMessage(
            {
              type: "scope:github-workspace-snapshot",
              channel: entry.channel,
              snapshot: event.snapshot,
            },
            "*",
          );
        }
        return;
      }
      case "drive-state": {
        if (event.tabId !== this.tabId) return;
        this.activeDrive = event.active;
        if (event.active === null && this.driveConfirmations.length > 0) {
          this.driveConfirmations = [];
        }
        this.emit();
        return;
      }
      case "drive-command": {
        if (event.tabId !== this.tabId) return;
        const entry = this.frames.get(event.windowId);
        if (entry && entry.windowId === "main" && !entry.element) {
          entry.element = this.getMainFrameElement();
        }
        const targetWindow = entry?.element?.contentWindow;
        if (!entry || entry.channel !== event.channel || !targetWindow) {
          if (hasAppBridge()) {
            void appIpc
              .sendDriveResult({
                tabId: this.tabId,
                driveId: event.driveId,
                channel: event.channel,
                ok: false,
                error: "The target app frame is not currently mounted.",
              })
              .catch(() => {});
          }
          return;
        }
        targetWindow.postMessage(
          {
            type: "scope:drive-run",
            channel: entry.channel,
            driveId: event.driveId,
            causeId: event.causeId,
            action: event.action,
            ...(event.screen !== undefined ? { screen: event.screen } : {}),
            ...(event.steps !== undefined ? { steps: event.steps } : {}),
            ...(event.query !== undefined ? { query: event.query } : {}),
            ...(event.tool !== undefined ? { tool: event.tool } : {}),
            ...(event.args !== undefined ? { args: event.args } : {}),
          },
          "*",
        );
        return;
      }
      case "drive-abort": {
        if (event.tabId !== this.tabId) return;
        const entry = this.frames.get(event.windowId);
        if (entry && entry.channel === event.channel) {
          entry.element?.contentWindow?.postMessage(
            { type: "scope:drive-abort", channel: entry.channel, driveId: event.driveId },
            "*",
          );
        }
        let changed = false;
        const remainingDriveConfirms = this.driveConfirmations.filter(
          (item) => item.driveId !== event.driveId,
        );
        if (remainingDriveConfirms.length !== this.driveConfirmations.length) {
          this.driveConfirmations = remainingDriveConfirms;
          changed = true;
        }
        const abortedCauseId =
          this.activeDrive?.driveId === event.driveId ? this.activeDrive.causeId : null;
        if (abortedCauseId) {
          const keep: ConfirmationPrompt[] = [];
          const cancelled: ConfirmationPrompt[] = [];
          for (const item of this.confirmations) {
            if (item.causeId === abortedCauseId) cancelled.push(item);
            else keep.push(item);
          }
          if (cancelled.length > 0) {
            this.confirmations = keep;
            changed = true;
            for (const item of cancelled) {
              item.resolve({ ok: false, denied: true, error: "Stopped by person." });
            }
          }
        }
        if (changed) this.emit();
        return;
      }
      case "drive-trace": {
        if (event.entry.tabId !== this.tabId) return;
        this.driveTrace = mergeDriveTraceEntries(this.driveTrace, [event.entry]);
        if (event.entry.status !== "running") {
          this.driveCompleteVersion += 1;
        }
        this.emit();
        return;
      }
      case "ai-stream": {
        if (event.tabId !== this.tabId) return;
        for (const entry of this.frames.values()) {
          if (entry.channel === event.channel) {
            entry.element?.contentWindow?.postMessage(
              {
                type: "scope:ai-event",
                channel: entry.channel,
                runId: event.runId,
                event: event.event,
              },
              "*",
            );
            break;
          }
        }
        return;
      }
    }
  };
}
