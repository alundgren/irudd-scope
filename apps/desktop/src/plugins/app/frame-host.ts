import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  appFrameName,
  type AppCapabilitiesSnapshot,
  type InvokeAppCapabilityResult,
  type PendingLinkConfirmation,
} from "../../capabilities/contract.ts";
import {
  CAPABILITIES,
  defaultCapabilityGrants,
  isCapabilityId,
} from "../../capabilities/registry.ts";
import { MAX_VFS_BATCH_BYTES } from "../../capabilities/vfs/paths.ts";
import {
  formatRuntimeErrorMessage,
  parseUiSnapshotItems,
  type AppRuntimeError,
  type AppUiSnapshotItem,
} from "./debug-console-model.ts";

const RUNTIME_ERROR_LIMIT = 100;
const SNAPSHOT_TIMEOUT_MS = 5_000;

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

type ConfirmationPrompt = PendingLinkConfirmation & {
  readonly resolve: (result: InvokeAppCapabilityResult) => void;
};

type FrameEntry = {
  readonly windowId: string;
  readonly channel: string;
  readonly frameName: string;
  element: HTMLIFrameElement | null;
  registration?: Promise<void>;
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
  const [confirmations, setConfirmations] = useState<ConfirmationPrompt[]>([]);
  const [runtimeErrors, setRuntimeErrors] = useState<AppRuntimeError[]>([]);
  const [mainFrameReadyVersion, setMainFrameReadyVersion] = useState(0);

  const framesRef = useRef(new Map<string, FrameEntry>());
  const windowsRef = useRef<AppFloatingWindow[]>([]);
  const snapshotRef = useRef<AppCapabilitiesSnapshot | null>(null);
  const confirmationsRef = useRef<ConfirmationPrompt[]>([]);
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
      const promise = window.scope
        .registerAppFrame({
          tabId,
          channel: entry.channel,
          windowId: entry.windowId,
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
      void window.scope
        .unregisterAppFrame({ tabId, channel: win.channel, windowId: win.id })
        .catch(() => {});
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
    },
    [closeAllWindows],
  );

  useEffect(() => {
    let active = true;
    void window.scope
      .appCapabilities(tabId)
      .then((initial) => {
        if (active) applySnapshot(initial);
      })
      .catch(() => {});
    const unsubscribe = window.scope.onAppCapabilitiesChanged((event) => {
      if (event.tabId === tabId) applySnapshot(event.snapshot);
    });
    const unsubscribeVfs = window.scope.onAppVfsChanged((payload) => {
      if (payload.tabId !== tabId) return;
      if (!snapshotRef.current?.grants.vfs.enabled) return;
      for (const entry of framesRef.current.values()) {
        entry.element?.contentWindow?.postMessage(
          { type: "scope:vfs-change", channel: entry.channel, event: payload.event },
          "*",
        );
      }
    });
    const unsubscribeGitHub = window.scope.onAppGitHubWorkspaceChanged?.((payload) => {
      if (payload.tabId !== tabId) return;
      if (!snapshotRef.current?.grants["github-workspace"].enabled) return;
      for (const entry of framesRef.current.values()) {
        entry.element?.contentWindow?.postMessage(
          {
            type: "scope:github-workspace-snapshot",
            channel: entry.channel,
            snapshot: payload.snapshot,
          },
          "*",
        );
      }
    });
    return () => {
      active = false;
      unsubscribe();
      unsubscribeVfs();
      unsubscribeGitHub?.();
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
    return () => {
      if (framesRef.current.get("main") === entry) framesRef.current.delete("main");
      for (const pending of pendingSnapshotsRef.current.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("App frame reloaded."));
      }
      pendingSnapshotsRef.current.clear();
      void window.scope.unregisterAppFrame({ tabId, channel: mainChannel }).catch(() => {});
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
      closeAllWindows();
    };
  }, [closeAllWindows]);

  const onMainFrameLoad = useCallback(() => {
    const entry = framesRef.current.get("main");
    if (!entry) return;
    entry.element = mainFrame.current;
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
        void window.scope
          .unregisterAppFrame({ tabId, channel: entry.channel, windowId: entry.windowId })
          .catch(() => {});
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
        const finalResult = await window.scope.confirmAppCapability({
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
        response = await window.scope.invokeAppCapability({
          tabId,
          channel: entry.channel,
          capability,
          method,
          args,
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
      if (
        data.type === "scope:capability-call" &&
        typeof data.id === "string" &&
        typeof data.capability === "string" &&
        typeof data.method === "string"
      ) {
        void handleCapabilityCall(entry, data.id, data.capability, data.method, data.args);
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
    runtimeErrors,
    clearRuntimeErrors,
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
