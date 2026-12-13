import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  appFrameName,
  type AppCapabilitiesSnapshot,
  type AppDriveActiveState,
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

function applyCapabilitySuccess({
  tabId,
  entry,
  capability,
  method,
  result,
  frames,
  nextZ,
  showLinkToast,
  addWindow,
  closeWindow,
}: {
  tabId: string;
  entry: FrameEntry;
  capability: string;
  method: string;
  result: unknown;
  frames: Map<string, FrameEntry>;
  nextZ: () => number;
  showLinkToast: (url: string) => void;
  addWindow: (win: AppFloatingWindow) => void;
  closeWindow: (id: string) => void;
}): unknown {
  if (capability === "external-links" && method === "open") {
    const openedUrl = (result as { url?: string } | null)?.url;
    if (openedUrl) showLinkToast(openedUrl);
    return result;
  }
  if (capability === "windows" && method === "open") {
    const opened = result as { id: string; screen: string; title: string; context: unknown };
    const winChannel = crypto.randomUUID();
    const winFrameName = appFrameName(tabId, winChannel);
    frames.set(opened.id, {
      windowId: opened.id,
      channel: winChannel,
      frameName: winFrameName,
      element: null,
    });
    addWindow({
      id: opened.id,
      openerId: entry.windowId,
      screen: opened.screen,
      title: opened.title,
      context: opened.context,
      channel: winChannel,
      frameName: winFrameName,
      z: nextZ(),
    });
    return { id: opened.id };
  }
  if (capability === "windows" && method === "close") {
    const targetId = (result as { id?: string | null } | null)?.id ?? entry.windowId;
    if (targetId && targetId !== "main") closeWindow(targetId);
    return null;
  }
  if (capability === "windows" && method === "broadcast") {
    for (const target of frames.values()) {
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

export function useAppCapabilitiesHost({
  tabId,
  mainFrame,
  mainChannel,
  mainFrameMounted = true,
}: {
  tabId: string;
  mainFrame: RefObject<HTMLIFrameElement | null>;
  mainChannel: string;
  mainFrameMounted?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<AppCapabilitiesSnapshot | null>(null);
  const [windows, setWindows] = useState<AppFloatingWindow[]>([]);
  const [linkToast, setLinkToast] = useState("");
  const [linkPreviewState, setLinkPreviewState] = useState<LinkPreviewState | null>(null);
  const [confirmations, setConfirmations] = useState<ConfirmationPrompt[]>([]);
  const [driveConfirmations, setDriveConfirmations] = useState<PendingDriveConfirmation[]>([]);
  const [activeDrive, setActiveDrive] = useState<AppDriveActiveState | null>(null);
  const [driveTrace, setDriveTrace] = useState<AppLiveDriveTraceEntry[]>([]);
  const [driveCompleteVersion, setDriveCompleteVersion] = useState(0);
  const [runtimeErrors, setRuntimeErrors] = useState<AppRuntimeError[]>([]);
  const [mainFrameReadyVersion, setMainFrameReadyVersion] = useState(0);

  const framesRef = useRef(new Map<string, FrameEntry>());
  const windowsRef = useRef<AppFloatingWindow[]>([]);
  const snapshotRef = useRef<AppCapabilitiesSnapshot | null>(null);
  const confirmationsRef = useRef<ConfirmationPrompt[]>([]);
  const driveConfirmationsRef = useRef<PendingDriveConfirmation[]>([]);
  const activeDriveRef = useRef<AppDriveActiveState | null>(null);
  const pendingSnapshotsRef = useRef(
    new Map<
      string,
      {
        readonly resolve: (items: AppUiSnapshotItem[]) => void;
        readonly reject: (error: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    >(),
  );
  const toastTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const zCounterRef = useRef(20);
  windowsRef.current = windows;
  snapshotRef.current = snapshot;
  activeDriveRef.current = activeDrive;

  const showLinkToast = useCallback((url: string) => {
    clearTimeout(toastTimerRef.current);
    setLinkToast(`Opened ${url}`);
    toastTimerRef.current = setTimeout(() => setLinkToast(""), 4_000);
  }, []);

  const dismissLinkToast = useCallback(() => {
    clearTimeout(toastTimerRef.current);
    setLinkToast("");
  }, []);

  const clearRuntimeErrors = useCallback(() => {
    setRuntimeErrors([]);
  }, []);

  const clearDriveTrace = useCallback(() => {
    setDriveTrace([]);
    if (!hasAppBridge()) return;
    void appIpc.clearDriveTrace(tabId).catch(() => {});
  }, [tabId]);

  const stopDrive = useCallback(() => {
    if (!hasAppBridge()) return;
    void appIpc.stopDrive(tabId).catch(() => {});
  }, [tabId]);

  const resolveDriveConfirmation = useCallback(
    (id: string, allow: boolean) => {
      const index = driveConfirmationsRef.current.findIndex((item) => item.id === id);
      if (index === -1) return;
      const prompt = driveConfirmationsRef.current[index]!;
      const nextQueue = [
        ...driveConfirmationsRef.current.slice(0, index),
        ...driveConfirmationsRef.current.slice(index + 1),
      ];
      driveConfirmationsRef.current = nextQueue;
      setDriveConfirmations(nextQueue);
      if (nextQueue.length === 0 && hasAppBridge()) {
        void appIpc
          .setDriveConfirmState({
            tabId,
            driveId: prompt.driveId,
            channel: prompt.channel,
            pending: false,
          })
          .catch(() => {});
      }
      const entry = framesRef.current.get(prompt.windowId);
      if (entry && entry.channel === prompt.channel) {
        entry.element?.contentWindow?.postMessage(
          { type: "scope:drive-confirm-result", channel: entry.channel, id: prompt.id, allow },
          "*",
        );
      }
    },
    [tabId],
  );

  const requestSnapshot = useCallback((): Promise<AppUiSnapshotItem[]> => {
    const mainEntry = framesRef.current.get("main");
    const target = mainEntry?.element?.contentWindow;
    if (!mainEntry || !target) {
      return Promise.reject(new Error("The app frame is not ready yet."));
    }
    return new Promise<AppUiSnapshotItem[]>((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pendingSnapshotsRef.current.delete(id);
        reject(new Error("Timed out waiting for UI snapshot from the app frame."));
      }, SNAPSHOT_TIMEOUT_MS);
      pendingSnapshotsRef.current.set(id, { resolve, reject, timer });
      target.postMessage({ type: "prototype:snapshot", id, channel: mainEntry.channel }, "*");
    });
  }, []);

  const ensureRegistered = useCallback(
    (entry: FrameEntry): Promise<void> => {
      if (entry.registration) return entry.registration;
      const promise = appIpc
        .registerFrame({
          tabId,
          channel: entry.channel,
          windowId: entry.windowId,
        })
        .then(() => {
          if (entry.latestWebMcpTools) {
            return appIpc
              .reportWebMcpTools({
                tabId,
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
    },
    [tabId],
  );

  const closeAllWindows = useCallback(() => {
    const current = windowsRef.current;
    if (current.length === 0) return;
    for (const win of current) {
      framesRef.current.delete(win.id);
      if (hasAppBridge()) {
        void appIpc
          .unregisterFrame({ tabId, channel: win.channel, windowId: win.id })
          .catch(() => {});
      }
    }
    setWindows([]);
  }, [tabId]);

  const applySnapshot = useCallback(
    (next: AppCapabilitiesSnapshot) => {
      snapshotRef.current = next;
      setSnapshot(next);
      const grants = grantBooleanMap(next);
      for (const entry of framesRef.current.values()) postGrants(entry, grants);
      if (!next.grants.windows.enabled) closeAllWindows();
      if (!next.grants["external-links"].enabled) {
        setLinkPreviewState(null);
      } else {
        const linkCfg = readExternalLinksConfig(next.grants["external-links"].config);
        setLinkPreviewState((prev) => {
          if (!prev) return null;
          let hostname = "";
          try {
            hostname = new URL(prev.preview.href).hostname;
          } catch {
            return null;
          }
          const outsideAllowlist =
            linkCfg.allowedDomains.length > 0 &&
            !matchesAllowedDomain(hostname, linkCfg.allowedDomains);
          return prev.preview.outsideAllowlist === outsideAllowlist
            ? prev
            : { ...prev, preview: { ...prev.preview, outsideAllowlist } };
        });
      }
    },
    [closeAllWindows],
  );

  useEffect(() => {
    let active = true;
    if (hasAppBridge()) {
      void appIpc
        .readCapabilities(tabId)
        .then((initial) => {
          if (active) applySnapshot(initial);
        })
        .catch(() => {});
      void appIpc
        .readDriveTrace(tabId)
        .then((initial) => {
          if (active && Array.isArray(initial)) {
            setDriveTrace((prev) => mergeDriveTraceEntries(prev, initial));
          }
        })
        .catch(() => {});
    }
    const unsubscribe = appIpc.subscribeEvents((event) => {
      switch (event.type) {
        case "capabilities-changed": {
          if (event.tabId === tabId) applySnapshot(event.snapshot);
          return;
        }
        case "vfs-changed": {
          if (event.tabId !== tabId) return;
          if (!snapshotRef.current?.grants.vfs.enabled) return;
          for (const entry of framesRef.current.values()) {
            entry.element?.contentWindow?.postMessage(
              { type: "scope:vfs-change", channel: entry.channel, event: event.event },
              "*",
            );
          }
          return;
        }
        case "github-workspace-changed": {
          if (event.tabId !== tabId) return;
          if (!snapshotRef.current?.grants["github-workspace"].enabled) return;
          for (const entry of framesRef.current.values()) {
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
          if (event.tabId !== tabId) return;
          activeDriveRef.current = event.active;
          setActiveDrive(event.active);
          if (event.active === null && driveConfirmationsRef.current.length > 0) {
            driveConfirmationsRef.current = [];
            setDriveConfirmations([]);
          }
          return;
        }
        case "drive-command": {
          if (event.tabId !== tabId) return;
          const entry = framesRef.current.get(event.windowId);
          const targetWindow = entry?.element?.contentWindow;
          if (!entry || entry.channel !== event.channel || !targetWindow) {
            if (hasAppBridge()) {
              void appIpc
                .sendDriveResult({
                  tabId,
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
          if (event.tabId !== tabId) return;
          const entry = framesRef.current.get(event.windowId);
          if (entry && entry.channel === event.channel) {
            entry.element?.contentWindow?.postMessage(
              { type: "scope:drive-abort", channel: entry.channel, driveId: event.driveId },
              "*",
            );
          }
          const remainingDriveConfirms = driveConfirmationsRef.current.filter(
            (item) => item.driveId !== event.driveId,
          );
          if (remainingDriveConfirms.length !== driveConfirmationsRef.current.length) {
            driveConfirmationsRef.current = remainingDriveConfirms;
            setDriveConfirmations(remainingDriveConfirms);
          }
          const abortedCauseId =
            activeDriveRef.current?.driveId === event.driveId
              ? activeDriveRef.current.causeId
              : null;
          if (abortedCauseId) {
            const keep: ConfirmationPrompt[] = [];
            const cancelled: ConfirmationPrompt[] = [];
            for (const item of confirmationsRef.current) {
              if (item.causeId === abortedCauseId) cancelled.push(item);
              else keep.push(item);
            }
            if (cancelled.length > 0) {
              confirmationsRef.current = keep;
              setConfirmations(keep);
              for (const item of cancelled) {
                item.resolve({ ok: false, denied: true, error: "Stopped by person." });
              }
            }
          }
          return;
        }
        case "drive-trace": {
          if (event.entry.tabId !== tabId) return;
          setDriveTrace((prev) => mergeDriveTraceEntries(prev, [event.entry]));
          if (event.entry.status !== "running") {
            setDriveCompleteVersion((version) => version + 1);
          }
          return;
        }
        case "ai-stream": {
          if (event.tabId !== tabId) return;
          for (const entry of framesRef.current.values()) {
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
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [tabId, applySnapshot]);

  useEffect(() => {
    if (!mainFrameMounted) {
      closeAllWindows();
      return;
    }
    const entry: FrameEntry = {
      windowId: "main",
      channel: mainChannel,
      frameName: appFrameName(tabId, mainChannel),
      element: mainFrame.current,
    };
    framesRef.current.set("main", entry);
    setLinkPreviewState(null);
    return () => {
      if (framesRef.current.get("main") === entry) framesRef.current.delete("main");
      setLinkPreviewState((prev) => (prev?.channel === mainChannel ? null : prev));
      for (const pending of pendingSnapshotsRef.current.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("App frame reloaded."));
      }
      pendingSnapshotsRef.current.clear();
      if (hasAppBridge()) {
        void appIpc.unregisterFrame({ tabId, channel: mainChannel }).catch(() => {});
      }
    };
  }, [tabId, mainChannel, mainFrame, mainFrameMounted, closeAllWindows]);

  useEffect(() => {
    return () => {
      clearTimeout(toastTimerRef.current);
      for (const pending of pendingSnapshotsRef.current.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("App tab closed."));
      }
      pendingSnapshotsRef.current.clear();
      const pending = confirmationsRef.current;
      confirmationsRef.current = [];
      for (const item of pending) {
        item.resolve({ ok: false, denied: true, error: "Opening external link was denied." });
      }
      driveConfirmationsRef.current = [];
      closeAllWindows();
    };
  }, [closeAllWindows]);

  const onMainFrameLoad = useCallback(() => {
    const entry = framesRef.current.get("main");
    if (!entry) return;
    entry.element = mainFrame.current;
    setLinkPreviewState((prev) => (prev?.channel === entry.channel ? null : prev));
    postGrants(entry, grantBooleanMap(snapshotRef.current));
    void ensureRegistered(entry);
  }, [mainFrame, ensureRegistered]);

  const attachWindowFrame = useCallback(
    (windowId: string, element: HTMLIFrameElement | null) => {
      const entry = framesRef.current.get(windowId);
      if (!entry || entry.element === element) return;
      entry.element = element;
      entry.registration = undefined;
      if (element) {
        element.addEventListener(
          "load",
          () => {
            if (entry.element !== element) return;
            postGrants(entry, grantBooleanMap(snapshotRef.current));
            void ensureRegistered(entry);
          },
          { once: true },
        );
      }
    },
    [ensureRegistered],
  );

  const focusWindow = useCallback((windowId: string) => {
    setWindows((prev) => {
      if (!prev.some((entry) => entry.id === windowId)) return prev;
      const z = ++zCounterRef.current;
      return prev.map((entry) => (entry.id === windowId ? { ...entry, z } : entry));
    });
  }, []);

  const closeWindow = useCallback(
    (windowId: string) => {
      if (windowId === "main") return;
      const entry = framesRef.current.get(windowId);
      framesRef.current.delete(windowId);
      if (entry) {
        setLinkPreviewState((prev) => (prev?.channel === entry.channel ? null : prev));
        if (hasAppBridge()) {
          void appIpc
            .unregisterFrame({ tabId, channel: entry.channel, windowId: entry.windowId })
            .catch(() => {});
        }
      }
      setWindows((prev) => prev.filter((item) => item.id !== windowId));
    },
    [tabId],
  );

  const resolveConfirmation = useCallback(
    async (token: string, allow: boolean) => {
      const index = confirmationsRef.current.findIndex((item) => item.token === token);
      if (index === -1) return;
      const activePrompt = confirmationsRef.current[index]!;
      const nextQueue = [
        ...confirmationsRef.current.slice(0, index),
        ...confirmationsRef.current.slice(index + 1),
      ];
      confirmationsRef.current = nextQueue;
      setConfirmations(nextQueue);
      try {
        const finalResult = await appIpc.confirmCapability({
          tabId,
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
    },
    [tabId],
  );

  useEffect(() => {
    const requestConfirmation = (pending: PendingLinkConfirmation) =>
      new Promise<InvokeAppCapabilityResult>((resolve) => {
        const entry: ConfirmationPrompt = { ...pending, resolve };
        const nextQueue = [...confirmationsRef.current, entry];
        confirmationsRef.current = nextQueue;
        setConfirmations(nextQueue);
      });

    const handleCapabilityCall = async (
      entry: FrameEntry,
      callId: string,
      capability: string,
      method: string,
      args: unknown,
      causeId?: string,
    ) => {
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
      await ensureRegistered(entry);
      let response: InvokeAppCapabilityResult;
      try {
        response = await appIpc.invokeCapability({
          tabId,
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
        response = await requestConfirmation(response.confirmation);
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
      const replyResult = applyCapabilitySuccess({
        tabId,
        entry,
        capability,
        method,
        result: response.result,
        frames: framesRef.current,
        nextZ: () => ++zCounterRef.current,
        showLinkToast,
        addWindow: (win) => setWindows((prev) => [...prev, win]),
        closeWindow,
      });
      postReply(entry, callId, { ok: true, result: replyResult });
    };

    const onMessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || typeof data.channel !== "string") return;
      const entry = [...framesRef.current.values()].find(
        (candidate) =>
          candidate.element?.contentWindow === event.source && candidate.channel === data.channel,
      );
      if (!entry) return;
      if (data.type === "prototype:ready") {
        postGrants(entry, grantBooleanMap(snapshotRef.current));
        void ensureRegistered(entry);
        if (entry.windowId === "main") {
          setMainFrameReadyVersion((version) => version + 1);
        }
        return;
      }
      if (data.type === "prototype:error") {
        const winTitle =
          entry.windowId === "main"
            ? "Main frame"
            : (windowsRef.current.find((w) => w.id === entry.windowId)?.title ??
              `Window ${entry.windowId.slice(0, 8)}`);
        const nextError: AppRuntimeError = {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          source: winTitle,
          message: formatRuntimeErrorMessage(data.message),
        };
        setRuntimeErrors((prev) => [...prev, nextError].slice(-RUNTIME_ERROR_LIMIT));
        return;
      }
      if (data.type === "prototype:result" && typeof data.id === "string") {
        const pending = pendingSnapshotsRef.current.get(data.id);
        if (!pending) return;
        pendingSnapshotsRef.current.delete(data.id);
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
      if (data.type === "scope:window-focus") {
        focusWindow(entry.windowId);
        return;
      }
      if (data.type === "scope:link-preview") {
        if (!snapshotRef.current?.grants["external-links"].enabled) {
          setLinkPreviewState((prev) => (prev?.channel === entry.channel ? null : prev));
          return;
        }
        if (data.href === null || data.href === "") {
          setLinkPreviewState((prev) => (prev?.channel === entry.channel ? null : prev));
          return;
        }
        if (typeof data.href !== "string") {
          setLinkPreviewState((prev) => (prev?.channel === entry.channel ? null : prev));
          return;
        }
        const inspected = inspectExternalLinkUrl(data.href);
        if (!inspected) {
          setLinkPreviewState((prev) => (prev?.channel === entry.channel ? null : prev));
          return;
        }
        const linkCfg = readExternalLinksConfig(
          snapshotRef.current?.grants["external-links"].config,
        );
        let hostname = "";
        try {
          hostname = new URL(inspected.href).hostname;
        } catch {
          setLinkPreviewState((prev) => (prev?.channel === entry.channel ? null : prev));
          return;
        }
        const outsideAllowlist =
          linkCfg.allowedDomains.length > 0 &&
          !matchesAllowedDomain(hostname, linkCfg.allowedDomains);
        setLinkPreviewState({
          channel: entry.channel,
          preview: { ...inspected, outsideAllowlist },
        });
        return;
      }
      if (data.type === "scope:webmcp-tools") {
        const uiTools = Array.isArray(data.uiTools)
          ? data.uiTools.slice(0, MAX_WEBMCP_REPORTED_TOOLS)
          : [];
        const appTools = Array.isArray(data.appTools)
          ? data.appTools.slice(0, MAX_WEBMCP_REPORTED_TOOLS)
          : [];
        entry.latestWebMcpTools = { uiTools, appTools };
        void ensureRegistered(entry)
          .then(() =>
            appIpc.reportWebMcpTools({
              tabId,
              channel: entry.channel,
              uiTools,
              appTools,
            }),
          )
          .catch(() => {});
        return;
      }
      if (data.type === "scope:drive-result" && typeof data.driveId === "string") {
        const ok = Boolean(data.ok);
        const boundedResult = ok ? boundDriveResultValue(data.result) : undefined;
        if (hasAppBridge()) {
          void appIpc
            .sendDriveResult({
              tabId,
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
      if (
        data.type === "scope:drive-confirm" &&
        typeof data.id === "string" &&
        typeof data.confirm === "string"
      ) {
        const active = activeDriveRef.current;
        if (
          !active ||
          typeof data.driveId !== "string" ||
          data.driveId !== active.driveId ||
          entry.windowId !== active.windowId
        ) {
          return;
        }
        if (
          driveConfirmationsRef.current.length >= MAX_DRIVE_CONFIRM_QUEUE ||
          driveConfirmationsRef.current.some((item) => item.id === data.id)
        ) {
          return;
        }
        const wasEmpty = driveConfirmationsRef.current.length === 0;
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
        const nextQueue = [...driveConfirmationsRef.current, prompt];
        driveConfirmationsRef.current = nextQueue;
        setDriveConfirmations(nextQueue);
        if (wasEmpty && hasAppBridge()) {
          void appIpc
            .setDriveConfirmState({
              tabId,
              driveId: active.driveId,
              channel: entry.channel,
              pending: true,
            })
            .catch(() => {});
        }
        return;
      }
      if (data.type === "scope:drive-confirm-cancel" && typeof data.id === "string") {
        const removed = driveConfirmationsRef.current.find(
          (item) => item.id === data.id && item.channel === entry.channel,
        );
        if (!removed) return;
        const nextQueue = driveConfirmationsRef.current.filter((item) => item.id !== data.id);
        driveConfirmationsRef.current = nextQueue;
        setDriveConfirmations(nextQueue);
        if (nextQueue.length === 0 && hasAppBridge()) {
          void appIpc
            .setDriveConfirmState({
              tabId,
              driveId: removed.driveId,
              channel: removed.channel,
              pending: false,
            })
            .catch(() => {});
        }
        return;
      }
      if (data.type === "scope:ai-abort" && typeof data.runId === "string") {
        if (hasAppBridge()) {
          void appIpc
            .abortAiRun({
              tabId,
              channel: entry.channel,
              runId: data.runId,
            })
            .catch(() => {});
        }
        return;
      }
      if (
        data.type === "scope:capability-call" &&
        typeof data.id === "string" &&
        typeof data.capability === "string" &&
        typeof data.method === "string"
      ) {
        const causeId =
          typeof data.causeId === "string" && data.causeId.length > 0 && data.causeId.length <= 128
            ? data.causeId
            : undefined;
        void handleCapabilityCall(entry, data.id, data.capability, data.method, data.args, causeId);
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [tabId, ensureRegistered, showLinkToast, closeWindow, focusWindow]);

  return {
    snapshot,
    applySnapshot,
    windows,
    linkToast,
    dismissLinkToast,
    linkPreview: linkPreviewState?.preview ?? null,
    runtimeErrors,
    clearRuntimeErrors,
    activeDrive,
    stopDrive,
    driveConfirmation: driveConfirmations[0] ?? null,
    resolveDriveConfirmation,
    driveTrace,
    clearDriveTrace,
    driveCompleteVersion,
    mainFrameReadyVersion,
    requestSnapshot,
    confirmation: confirmations[0] ?? null,
    resolveConfirmation,
    onMainFrameLoad,
    attachWindowFrame,
    focusWindow,
    closeWindow,
  };
}
