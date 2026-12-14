import type { AppAiStreamEvent } from "../contract.ts";
import type { AppGitHubWorkspaceSnapshot } from "../github-workspace/types.ts";
import { reconstructVfsError } from "../vfs/client.ts";
import type { VfsChangeEvent } from "../vfs/types.ts";
import { getActiveCauseId } from "../webmcp.ts";

export type AppCapabilitiesClient = Readonly<{
  list(): Record<string, boolean>;
  has(id: string): boolean;
  watch(listener: (grants: Record<string, boolean>) => void): () => void;
}>;

export type AppSdkRpc = {
  readonly capabilities: AppCapabilitiesClient;
  post(message: Record<string, unknown>): void;
  callCapability<T>(capability: string, method: string, args: unknown): Promise<T>;
  onGrantsChange(
    listener: (prev: Record<string, boolean>, next: Record<string, boolean>) => void,
  ): () => void;
  onWindowMessage(listener: (message: { senderId: string; value: unknown }) => void): () => void;
  onVfsChange(listener: (event: VfsChangeEvent) => void): () => void;
  onGitHubSnapshot(listener: (snapshot: AppGitHubWorkspaceSnapshot) => void): () => void;
  registerAiStream(runId: string, listener: (event: AppAiStreamEvent) => void): () => void;
};

export function readJsonScript<T>(id: string, fallback: T): T {
  const el = document.getElementById(id);
  if (!el?.textContent) return fallback;
  try {
    return JSON.parse(el.textContent) as T;
  } catch {
    return fallback;
  }
}

export function readPrototypeData(name: string): unknown {
  for (const el of document.querySelectorAll<HTMLScriptElement>("script[data-prototype-data]")) {
    if (el.dataset.prototypeData !== name || !el.textContent) continue;
    try {
      return JSON.parse(el.textContent) as unknown;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

export function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw, "about:blank");
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

export function createStaticCapabilities(): AppCapabilitiesClient {
  const initialGrants = readJsonScript<Record<string, boolean>>("scope-capabilities-init", {});
  return Object.freeze({
    list: (): Record<string, boolean> => ({ ...initialGrants }),
    has: (id: string): boolean => Boolean(initialGrants[id]),
    watch(listener: (grants: Record<string, boolean>) => void): () => void {
      try {
        listener({ ...initialGrants });
      } catch (error) {
        console.error(error);
      }
      return () => {};
    },
  });
}

export function createLiveRpc(): AppSdkRpc {
  const channel =
    document.querySelector<HTMLMetaElement>('meta[name="scope-channel"]')?.content || undefined;
  let currentGrants: Record<string, boolean> = readJsonScript<Record<string, boolean>>(
    "scope-capabilities-init",
    {},
  );

  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  const activeAiStreams = new Map<string, (event: AppAiStreamEvent) => void>();
  const messageWatchers = new Set<(message: { senderId: string; value: unknown }) => void>();
  const grantWatchers = new Set<(grants: Record<string, boolean>) => void>();
  const grantTransitions = new Set<
    (prev: Record<string, boolean>, next: Record<string, boolean>) => void
  >();
  const vfsWatchers = new Set<(event: VfsChangeEvent) => void>();
  const githubSnapshotListeners = new Set<(snapshot: AppGitHubWorkspaceSnapshot) => void>();

  function post(message: Record<string, unknown>) {
    if (window.parent !== window && channel) {
      window.parent.postMessage({ ...message, channel }, "*");
    }
  }

  function callCapability<T>(capability: string, method: string, args: unknown): Promise<T> {
    if (!channel || window.parent === window) {
      return Promise.reject(new Error("Capability host is not available."));
    }
    const id = crypto.randomUUID();
    const causeId = getActiveCauseId();
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        post({
          type: "scope:capability-call",
          id,
          capability,
          method,
          args,
          ...(causeId ? { causeId } : {}),
        });
      } catch (error) {
        pending.delete(id);
        reject(error instanceof Error ? error : new Error("Could not send capability call."));
      }
    });
  }

  function handleHostMessage(event: MessageEvent) {
    if (event.source !== window.parent || window.parent === window) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || !channel || data.channel !== channel) return;

    if (data.type === "scope:capability-result" && typeof data.id === "string") {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.ok) entry.resolve(data.result);
      else entry.reject(reconstructVfsError(data, "Capability call failed."));
      return;
    }

    if (data.type === "scope:window-message" && data.message && typeof data.message === "object") {
      const message = data.message as { senderId: string; value: unknown };
      for (const watcher of messageWatchers) {
        try {
          watcher(message);
        } catch (error) {
          console.error(error);
        }
      }
      return;
    }

    if (data.type === "scope:capability-grants" && data.grants && typeof data.grants === "object") {
      const prevGrants = currentGrants;
      currentGrants = { ...(data.grants as Record<string, boolean>) };
      for (const transition of grantTransitions) {
        try {
          transition(prevGrants, currentGrants);
        } catch (error) {
          console.error(error);
        }
      }
      const snapshot = { ...currentGrants };
      for (const watcher of grantWatchers) {
        try {
          watcher(snapshot);
        } catch (error) {
          console.error(error);
        }
      }
      return;
    }

    if (data.type === "scope:vfs-change" && data.event && typeof data.event === "object") {
      const changeEvent = data.event as VfsChangeEvent;
      for (const watcher of vfsWatchers) {
        try {
          watcher(changeEvent);
        } catch (error) {
          console.error(error);
        }
      }
      return;
    }

    if (
      data.type === "scope:github-workspace-snapshot" &&
      data.snapshot &&
      typeof data.snapshot === "object"
    ) {
      const snapshot = data.snapshot as AppGitHubWorkspaceSnapshot;
      for (const listener of githubSnapshotListeners) {
        try {
          listener(snapshot);
        } catch (error) {
          console.error(error);
        }
      }
      return;
    }

    if (
      data.type === "scope:ai-event" &&
      typeof data.runId === "string" &&
      data.event &&
      typeof data.event === "object"
    ) {
      const listener = activeAiStreams.get(data.runId);
      if (listener) {
        try {
          listener(data.event as AppAiStreamEvent);
        } catch (error) {
          console.error(error);
        }
      }
    }
  }

  window.addEventListener("message", handleHostMessage);

  const capabilities: AppCapabilitiesClient = Object.freeze({
    list: (): Record<string, boolean> => ({ ...currentGrants }),
    has: (id: string): boolean => Boolean(currentGrants[id]),
    watch(listener: (grants: Record<string, boolean>) => void): () => void {
      grantWatchers.add(listener);
      try {
        listener({ ...currentGrants });
      } catch (error) {
        console.error(error);
      }
      return () => {
        grantWatchers.delete(listener);
      };
    },
  });

  return {
    capabilities,
    post,
    callCapability,
    onGrantsChange(listener) {
      grantTransitions.add(listener);
      return () => {
        grantTransitions.delete(listener);
      };
    },
    onWindowMessage(listener) {
      messageWatchers.add(listener);
      return () => {
        messageWatchers.delete(listener);
      };
    },
    onVfsChange(listener) {
      vfsWatchers.add(listener);
      return () => {
        vfsWatchers.delete(listener);
      };
    },
    onGitHubSnapshot(listener) {
      githubSnapshotListeners.add(listener);
      return () => {
        githubSnapshotListeners.delete(listener);
      };
    },
    registerAiStream(runId, listener) {
      activeAiStreams.set(runId, listener);
      return () => {
        activeAiStreams.delete(runId);
      };
    },
  };
}
