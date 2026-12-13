// Runtime SDK imported as `@scope/app` through the sandboxed frame's import map.
// Communicates with the host over postMessage stamped with the per-mount `channel` nonce.

import type { AiModelRole } from "./ai/config.ts";
import type {
  AppAiRunResult,
  AppAiStreamEvent,
  AppAiToolCallSummary,
  AppAiUsage,
} from "./contract.ts";
import {
  createPreviewGitHubWorkspaceSnapshot,
  type AppGitHubWorkspaceSnapshot,
  type AppGitHubWorkspaceSyncStatus,
  type WorkspaceBoard,
  type WorkspaceBoardRef,
  type WorkspaceCommitPair,
  type WorkspaceIssueDetail,
  type WorkspaceIssueFacts,
  type WorkspaceMilestone,
  type WorkspacePullRequestDetail,
  type WorkspacePullRequestDetailResult,
  type WorkspacePullRequestFacts,
  type WorkspaceRepository,
  type WorkspaceTransition,
} from "./github-workspace/types.ts";
import { MemoryVfs } from "./vfs/memory.ts";
import { FileError, isFileErrorReason } from "./vfs/paths.ts";
import { ensureFrameWebMcpRegistry, getActiveCauseId } from "./webmcp.ts";
import type {
  VfsApplyResult,
  VfsChangeEvent,
  VfsEntry,
  VfsOp,
  VfsReadRangeResult,
  VfsReadResult,
  VfsRef,
  VfsRevision,
  VfsSnapshot,
} from "./vfs/types.ts";

export { FileError };
export type {
  AiModelRole,
  AppAiRunResult as AiRunResult,
  AppAiStreamEvent as AiStreamEvent,
  AppAiToolCallSummary as AiToolCallSummary,
  AppAiUsage as AiUsage,
  AppGitHubWorkspaceSnapshot,
  AppGitHubWorkspaceSyncStatus,
  VfsApplyResult,
  VfsChangeEvent,
  VfsEntry,
  VfsOp,
  VfsReadRangeResult,
  VfsReadResult,
  VfsRef,
  VfsRevision,
  VfsSnapshot,
  WorkspaceBoard,
  WorkspaceBoardRef,
  WorkspaceCommitPair,
  WorkspaceIssueDetail,
  WorkspaceIssueFacts,
  WorkspaceMilestone,
  WorkspacePullRequestDetail,
  WorkspacePullRequestDetailResult,
  WorkspacePullRequestFacts,
  WorkspaceRepository,
  WorkspaceTransition,
};

export type AppWindowContext = {
  readonly id: string;
  readonly openerId: string | null;
  readonly context: unknown;
};

export type AppWindowMessage = {
  readonly senderId: string;
  readonly value: unknown;
};

export type OpenWindowOptions = {
  readonly screen: string;
  readonly title?: string;
  readonly context?: unknown;
};

export type VfsWriteOptions = {
  readonly ifVersion?: number | null;
  readonly parents?: boolean;
};

export type VfsMkdirOptions = {
  readonly parents?: boolean;
};

export type VfsMoveOptions = {
  readonly overwrite?: boolean;
  readonly parents?: boolean;
};

export type VfsRemoveOptions = {
  readonly recursive?: boolean;
  readonly ifVersion?: number;
};

export type VfsBlobUrl = {
  readonly url: string;
  readonly revoke: () => void;
};

export type AiMessage = {
  readonly role: "user" | "assistant";
  readonly content: string;
};

export type AiCompleteOptions = {
  readonly role?: AiModelRole;
  readonly system?: string;
  readonly prompt?: string;
  readonly messages?: readonly AiMessage[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: AppAiStreamEvent) => void;
  readonly onDelta?: (delta: string) => void;
};

export type AiRunOptions = AiCompleteOptions & {
  readonly tools?: readonly string[];
  readonly maxSteps?: number;
  readonly onToolCall?: (event: Extract<AppAiStreamEvent, { type: "tool_call" }>) => void;
  readonly onToolResult?: (event: Extract<AppAiStreamEvent, { type: "tool_result" }>) => void;
};

export type AiRunHandle = Promise<AppAiRunResult> & {
  readonly runId: string;
  readonly abort: () => void;
  [Symbol.asyncIterator](): AsyncIterator<AppAiStreamEvent>;
};

const channel =
  document.querySelector<HTMLMetaElement>('meta[name="scope-channel"]')?.content || undefined;

export const isPreview =
  document.querySelector<HTMLMetaElement>('meta[name="scope-preview"]')?.content === "1";

ensureFrameWebMcpRegistry();

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function readJsonScript<T>(id: string, fallback: T): T {
  const el = document.getElementById(id);
  if (!el?.textContent) return fallback;
  try {
    return JSON.parse(el.textContent) as T;
  } catch {
    return fallback;
  }
}

function readPrototypeData(name: string): unknown {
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

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

const rawWindowContext = readJsonScript<AppWindowContext>("scope-window-context", {
  id: "main",
  openerId: null,
  context: null,
});

const windowContext: AppWindowContext = deepFreeze({
  id: typeof rawWindowContext?.id === "string" ? rawWindowContext.id : "main",
  openerId: typeof rawWindowContext?.openerId === "string" ? rawWindowContext.openerId : null,
  context: rawWindowContext?.context ?? null,
});

let currentGrants: Record<string, boolean> = readJsonScript<Record<string, boolean>>(
  "scope-capabilities-init",
  {},
);

const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
const activeAiStreams = new Map<string, (event: AppAiStreamEvent) => void>();
const messageWatchers = new Set<(message: AppWindowMessage) => void>();
const grantWatchers = new Set<(grants: Record<string, boolean>) => void>();
const vfsWatchers = new Set<(event: VfsChangeEvent) => void>();
const githubWatchers = new Set<(snapshot: AppGitHubWorkspaceSnapshot) => void>();
let latestGitHubSnapshot: AppGitHubWorkspaceSnapshot | null = null;
let latestGitHubGeneration = -1;

function deliverGitHubSnapshot(raw: AppGitHubWorkspaceSnapshot): AppGitHubWorkspaceSnapshot {
  const frozen = deepFreeze(raw);
  if (frozen.generation < latestGitHubGeneration) {
    return latestGitHubSnapshot ?? frozen;
  }
  const changed = latestGitHubSnapshot === null || frozen.generation !== latestGitHubGeneration;
  latestGitHubGeneration = frozen.generation;
  latestGitHubSnapshot = frozen;
  if (changed) {
    for (const watcher of githubWatchers) {
      try {
        watcher(frozen);
      } catch (error) {
        console.error(error);
      }
    }
  }
  return frozen;
}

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
    else {
      const errorMessage = typeof data.error === "string" ? data.error : "Capability call failed.";
      if (isFileErrorReason(data.code)) {
        entry.reject(
          new FileError(data.code, typeof data.path === "string" ? data.path : "", errorMessage),
        );
      } else {
        entry.reject(new Error(errorMessage));
      }
    }
    return;
  }

  if (data.type === "scope:window-message" && data.message && typeof data.message === "object") {
    const message = data.message as AppWindowMessage;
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
    const prevGitHubEnabled = Boolean(currentGrants["github-workspace"]);
    currentGrants = { ...(data.grants as Record<string, boolean>) };
    const nextGitHubEnabled = Boolean(currentGrants["github-workspace"]);
    if (!nextGitHubEnabled) {
      latestGitHubSnapshot = null;
      latestGitHubGeneration = -1;
    } else if (!prevGitHubEnabled && githubWatchers.size > 0) {
      void githubWorkspace.snapshot().catch(() => {});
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
    deliverGitHubSnapshot(data.snapshot as AppGitHubWorkspaceSnapshot);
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

export const capabilities = Object.freeze({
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

function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw, "about:blank");
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

export async function openExternal(url: string): Promise<{ url: string; preview?: boolean }> {
  if (isPreview) {
    const parsed = parseHttpUrl(String(url ?? ""));
    if (!parsed || parsed.username || parsed.password) {
      throw new Error("External links must use HTTP or HTTPS without embedded credentials.");
    }
    return { url: parsed.href, preview: true };
  }
  return callCapability<{ url: string }>("external-links", "open", { url });
}

export const windows = Object.freeze({
  window: windowContext,
  async open(options: OpenWindowOptions): Promise<{ id: string; preview?: boolean }> {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new Error("Window open options must be an object naming a saved screen.");
    }
    if ("html" in options) {
      throw new Error("App windows open saved screens by name and do not accept raw HTML.");
    }
    if (isPreview) {
      return { id: "preview-window", preview: true };
    }
    return callCapability<{ id: string }>("windows", "open", options);
  },
  async close(id: string = windowContext.id): Promise<void> {
    if (isPreview) return;
    await callCapability("windows", "close", { id });
  },
  async broadcast(value: unknown): Promise<void> {
    if (isPreview) {
      const cloned = JSON.parse(JSON.stringify(value ?? null)) as unknown;
      for (const watcher of messageWatchers) {
        try {
          watcher({ senderId: windowContext.id, value: cloned });
        } catch (error) {
          console.error(error);
        }
      }
      return;
    }
    await callCapability("windows", "broadcast", { value });
  },
  watch(listener: (message: AppWindowMessage) => void): () => void {
    messageWatchers.add(listener);
    return () => {
      messageWatchers.delete(listener);
    };
  },
});

let previewVfsInstance: MemoryVfs | null = null;
function previewVfs(): MemoryVfs {
  if (!previewVfsInstance) {
    previewVfsInstance = new MemoryVfs();
    const seed = readPrototypeData("vfs");
    if (seed !== undefined) previewVfsInstance.seed(seed);
  }
  return previewVfsInstance;
}

function toBytes(input: Uint8Array | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new FileError("InvalidOperation", "", "Expected Uint8Array or ArrayBuffer.");
}

function normalizeReadBytes(raw: Uint8Array | ArrayBuffer): Uint8Array {
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}

export const vfs = Object.freeze({
  async stat(ref: VfsRef): Promise<VfsEntry> {
    if (isPreview) return previewVfs().stat(ref);
    return callCapability<VfsEntry>("vfs", "stat", { ref });
  },
  async list(ref: VfsRef = "/"): Promise<VfsEntry[]> {
    if (isPreview) return previewVfs().list(ref);
    return callCapability<VfsEntry[]>("vfs", "list", { ref });
  },
  async walk(ref: VfsRef = "/"): Promise<VfsEntry[]> {
    if (isPreview) return previewVfs().walk(ref);
    return callCapability<VfsEntry[]>("vfs", "walk", { ref });
  },
  async readBytes(ref: VfsRef, limit?: number): Promise<Uint8Array> {
    if (isPreview) return previewVfs().read(ref, limit).bytes;
    const res = await callCapability<VfsReadResult>("vfs", "read", {
      ref,
      ...(limit !== undefined ? { limit } : {}),
    });
    return normalizeReadBytes(res.bytes);
  },
  async readText(ref: VfsRef, limit?: number): Promise<string> {
    const bytes = await vfs.readBytes(ref, limit);
    return textDecoder.decode(bytes);
  },
  async readRange(ref: VfsRef, start: number, length: number): Promise<VfsReadRangeResult> {
    if (isPreview) return previewVfs().readRange(ref, start, length);
    const res = await callCapability<VfsReadRangeResult>("vfs", "readRange", {
      ref,
      start,
      length,
    });
    return { ...res, bytes: normalizeReadBytes(res.bytes) };
  },
  async writeBytes(
    ref: VfsRef,
    bytes: Uint8Array | ArrayBuffer,
    options: VfsWriteOptions = {},
  ): Promise<VfsEntry> {
    const payload = toBytes(bytes);
    if (isPreview) {
      const applied = previewVfs().apply(
        [
          {
            op: "write",
            ref,
            bytes: payload,
            ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
            parents: Boolean(options.parents),
          },
        ],
        "app",
      );
      return applied.results[0]!;
    }
    return callCapability<VfsEntry>("vfs", "write", {
      ref,
      bytes: payload,
      ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
      parents: Boolean(options.parents),
    });
  },
  async writeText(ref: VfsRef, text: string, options: VfsWriteOptions = {}): Promise<VfsEntry> {
    return vfs.writeBytes(ref, textEncoder.encode(String(text)), options);
  },
  async mkdir(path: string, options: VfsMkdirOptions = {}): Promise<VfsEntry> {
    if (isPreview) {
      const applied = previewVfs().apply(
        [{ op: "mkdir", path, parents: Boolean(options.parents) }],
        "app",
      );
      return applied.results[0]!;
    }
    return callCapability<VfsEntry>("vfs", "mkdir", { path, parents: Boolean(options.parents) });
  },
  async rename(ref: VfsRef, name: string): Promise<VfsEntry> {
    if (isPreview) {
      const applied = previewVfs().apply([{ op: "rename", ref, name }], "app");
      return applied.results[0]!;
    }
    return callCapability<VfsEntry>("vfs", "rename", { ref, name });
  },
  async move(ref: VfsRef, to: string, options: VfsMoveOptions = {}): Promise<VfsEntry> {
    if (isPreview) {
      const applied = previewVfs().apply(
        [
          {
            op: "move",
            ref,
            to,
            overwrite: Boolean(options.overwrite),
            parents: Boolean(options.parents),
          },
        ],
        "app",
      );
      return applied.results[0]!;
    }
    return callCapability<VfsEntry>("vfs", "move", {
      ref,
      to,
      overwrite: Boolean(options.overwrite),
      parents: Boolean(options.parents),
    });
  },
  async copy(ref: VfsRef, to: string, options: VfsMoveOptions = {}): Promise<VfsEntry> {
    if (isPreview) {
      const applied = previewVfs().apply(
        [
          {
            op: "copy",
            ref,
            to,
            overwrite: Boolean(options.overwrite),
            parents: Boolean(options.parents),
          },
        ],
        "app",
      );
      return applied.results[0]!;
    }
    return callCapability<VfsEntry>("vfs", "copy", {
      ref,
      to,
      overwrite: Boolean(options.overwrite),
      parents: Boolean(options.parents),
    });
  },
  async remove(ref: VfsRef, options: VfsRemoveOptions = {}): Promise<void> {
    if (isPreview) {
      previewVfs().apply(
        [
          {
            op: "remove",
            ref,
            recursive: Boolean(options.recursive),
            ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
          },
        ],
        "app",
      );
      return;
    }
    await callCapability("vfs", "remove", {
      ref,
      recursive: Boolean(options.recursive),
      ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
    });
  },
  async apply(ops: readonly VfsOp[]): Promise<VfsApplyResult> {
    if (isPreview) return previewVfs().apply(ops, "app");
    return callCapability<VfsApplyResult>("vfs", "apply", { ops });
  },
  async history(ref: VfsRef): Promise<VfsRevision[]> {
    if (isPreview) return previewVfs().history(ref);
    return callCapability<VfsRevision[]>("vfs", "history", { ref });
  },
  async snapshot(): Promise<VfsSnapshot> {
    if (isPreview) return previewVfs().snapshot();
    return callCapability<VfsSnapshot>("vfs", "snapshot", {});
  },
  watch(listener: (event: VfsChangeEvent) => void): () => void {
    if (isPreview) return previewVfs().watch(listener);
    vfsWatchers.add(listener);
    return () => {
      vfsWatchers.delete(listener);
    };
  },
  async toBlobUrl(ref: VfsRef, mediaType = "application/octet-stream"): Promise<VfsBlobUrl> {
    const bytes = await vfs.readBytes(ref);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: mediaType });
    const url = URL.createObjectURL(blob);
    let revoked = false;
    return {
      url,
      revoke() {
        if (!revoked) {
          revoked = true;
          URL.revokeObjectURL(url);
        }
      },
    };
  },
});

let previewGitHubSnapshotCache: AppGitHubWorkspaceSnapshot | null = null;
function previewGitHubSnapshot(): AppGitHubWorkspaceSnapshot {
  if (!previewGitHubSnapshotCache) {
    previewGitHubSnapshotCache = deepFreeze(
      createPreviewGitHubWorkspaceSnapshot(readPrototypeData("githubWorkspace")),
    );
  }
  return previewGitHubSnapshotCache;
}

const PREVIEW_GITHUB_ERROR = "GitHub workspace is not connected in preview.";

export const githubWorkspace = Object.freeze({
  async snapshot(): Promise<AppGitHubWorkspaceSnapshot> {
    if (isPreview) return previewGitHubSnapshot();
    const res = await callCapability<AppGitHubWorkspaceSnapshot>(
      "github-workspace",
      "snapshot",
      {},
    );
    return deliverGitHubSnapshot(res);
  },
  watch(listener: (snapshot: AppGitHubWorkspaceSnapshot) => void): () => void {
    if (isPreview) {
      try {
        listener(previewGitHubSnapshot());
      } catch (error) {
        console.error(error);
      }
      return () => {};
    }
    githubWatchers.add(listener);
    if (latestGitHubSnapshot) {
      try {
        listener(latestGitHubSnapshot);
      } catch (error) {
        console.error(error);
      }
    } else if (currentGrants["github-workspace"]) {
      void githubWorkspace.snapshot().catch(() => {});
    }
    return () => {
      githubWatchers.delete(listener);
    };
  },
  async sync(): Promise<AppGitHubWorkspaceSnapshot> {
    if (isPreview) throw new Error(PREVIEW_GITHUB_ERROR);
    const res = await callCapability<AppGitHubWorkspaceSnapshot>("github-workspace", "sync", {});
    return deliverGitHubSnapshot(res);
  },
  async prDetail(
    nodeId: string,
    captured?: WorkspaceCommitPair,
  ): Promise<WorkspacePullRequestDetail> {
    if (isPreview) throw new Error(PREVIEW_GITHUB_ERROR);
    return callCapability<WorkspacePullRequestDetail>("github-workspace", "prDetail", {
      nodeId,
      ...(captured !== undefined ? { captured } : {}),
    });
  },
  async loadPrDetails(nodeIds: readonly string[]): Promise<WorkspacePullRequestDetailResult[]> {
    if (isPreview) throw new Error(PREVIEW_GITHUB_ERROR);
    return callCapability<WorkspacePullRequestDetailResult[]>("github-workspace", "loadPrDetails", {
      nodeIds,
    });
  },
  async issueDetail(nodeId: string): Promise<WorkspaceIssueDetail> {
    if (isPreview) throw new Error(PREVIEW_GITHUB_ERROR);
    return callCapability<WorkspaceIssueDetail>("github-workspace", "issueDetail", { nodeId });
  },
});

const PREVIEW_AI_TEXT = "[Preview mode: AI output placeholder]";

function makePreviewAiResult(role: AiModelRole): AppAiRunResult {
  return deepFreeze({
    runId: "preview-run",
    causeId: "preview-cause",
    role,
    model: "preview",
    text: PREVIEW_AI_TEXT,
    steps: 1,
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    },
    toolCalls: [],
    preview: true as const,
  });
}

function attachAiHandle(
  promise: Promise<AppAiRunResult>,
  runId: string,
  abort: () => void,
  events: {
    push: (event: AppAiStreamEvent) => void;
    close: (error?: Error) => void;
    iterate: () => AsyncIterator<AppAiStreamEvent>;
  },
): AiRunHandle {
  const handle = promise as AiRunHandle;
  return Object.defineProperties(handle, {
    runId: { value: runId, enumerable: true },
    abort: { value: abort, enumerable: true },
    [Symbol.asyncIterator]: {
      value: () => {
        // Prevent unhandled rejection when caller consumes errors via `for await`.
        void promise.catch(() => {});
        return events.iterate();
      },
    },
  });
}

function createEventQueue() {
  const buffered: AppAiStreamEvent[] = [];
  const waiters: ((result: IteratorResult<AppAiStreamEvent>) => void)[] = [];
  const errorWaiters: ((error: Error) => void)[] = [];
  let closed = false;
  let closeError: Error | null = null;

  return {
    push(event: AppAiStreamEvent) {
      if (closed) return;
      const waiter = waiters.shift();
      errorWaiters.shift();
      if (waiter) {
        waiter({ value: event, done: false });
      } else {
        buffered.push(event);
      }
    },
    close(error?: Error) {
      if (closed) return;
      closed = true;
      closeError = error ?? null;
      while (waiters.length > 0) {
        const resolve = waiters.shift()!;
        const reject = errorWaiters.shift()!;
        if (closeError) reject(closeError);
        else resolve({ value: undefined, done: true });
      }
    },
    iterate(): AsyncIterator<AppAiStreamEvent> {
      return {
        next() {
          if (buffered.length > 0) {
            return Promise.resolve({ value: buffered.shift()!, done: false });
          }
          if (closed) {
            if (closeError) {
              const err = closeError;
              closeError = null;
              return Promise.reject(err);
            }
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise<IteratorResult<AppAiStreamEvent>>((resolve, reject) => {
            waiters.push(resolve);
            errorWaiters.push(reject);
          });
        },
      };
    },
  };
}

function startAiRequest(method: "run" | "complete", options: AiRunOptions): AiRunHandle {
  const queue = createEventQueue();

  if (isPreview) {
    const previewRole: AiModelRole = options?.role === "smart" ? "smart" : "fast";
    const result = makePreviewAiResult(previewRole);
    const events: AppAiStreamEvent[] = [
      {
        type: "start",
        runId: result.runId,
        causeId: result.causeId,
        model: result.model,
        role: result.role,
      },
      { type: "delta", runId: result.runId, step: 1, text: result.text },
      { type: "done", runId: result.runId, result },
    ];
    for (const ev of events) {
      queue.push(ev);
      try {
        options?.onEvent?.(ev);
        if (ev.type === "delta") options?.onDelta?.(ev.text);
      } catch (error) {
        console.error(error);
      }
    }
    queue.close();
    return attachAiHandle(Promise.resolve(result), result.runId, () => {}, queue);
  }

  const runId = crypto.randomUUID();
  let aborted = false;
  const abort = () => {
    if (aborted) return;
    aborted = true;
    post({ type: "scope:ai-abort", runId });
  };

  if (options?.signal?.aborted) {
    const err = new Error("AI run was aborted before starting.");
    queue.close(err);
    return attachAiHandle(Promise.reject(err), runId, () => {}, queue);
  }

  const onSignalAbort = () => abort();
  options?.signal?.addEventListener("abort", onSignalAbort, { once: true });

  activeAiStreams.set(runId, (ev) => {
    queue.push(ev);
    options?.onEvent?.(ev);
    if (ev.type === "delta") options?.onDelta?.(ev.text);
    else if (ev.type === "tool_call") options?.onToolCall?.(ev);
    else if (ev.type === "tool_result") options?.onToolResult?.(ev);
  });

  const args: Record<string, unknown> = {
    runId,
    ...(options?.role !== undefined ? { role: options.role } : {}),
    ...(options?.system !== undefined ? { system: options.system } : {}),
    ...(options?.prompt !== undefined ? { prompt: options.prompt } : {}),
    ...(options?.messages !== undefined ? { messages: options.messages } : {}),
    ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
  };
  if (method === "run") {
    if (options?.tools !== undefined) args.tools = options.tools;
    if (options?.maxSteps !== undefined) args.maxSteps = options.maxSteps;
  }

  const promise = callCapability<AppAiRunResult>("ai", method, args)
    .then((result) => {
      queue.close();
      return result;
    })
    .catch((error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      queue.close(err);
      throw err;
    })
    .finally(() => {
      activeAiStreams.delete(runId);
      options?.signal?.removeEventListener("abort", onSignalAbort);
    });

  return attachAiHandle(promise, runId, abort, queue);
}

export const ai = Object.freeze({
  run(options: AiRunOptions): AiRunHandle {
    return startAiRequest("run", options);
  },
  complete(options: AiCompleteOptions): Promise<AppAiRunResult> {
    return startAiRequest("complete", options);
  },
});

function safeDecodeFragment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function scrollToHash(rawHref: string): void {
  const fragment = rawHref.slice(1);
  if (!fragment) {
    window.scrollTo({ top: 0 });
    return;
  }
  const targetId = safeDecodeFragment(fragment);
  const el =
    document.getElementById(targetId) ?? document.querySelector(`[name="${CSS.escape(targetId)}"]`);
  if (el) el.scrollIntoView();
}

function findAnchor(event: Event): HTMLAnchorElement | null {
  for (const node of event.composedPath()) {
    if (node instanceof HTMLAnchorElement && node.hasAttribute("href")) return node;
  }
  const target = event.target instanceof Element ? event.target : null;
  return target?.closest<HTMLAnchorElement>("a[href]") ?? null;
}

function resolvePreviewHref(anchor: HTMLAnchorElement | null): string | null {
  if (!anchor) return null;
  const rawHref = anchor.getAttribute("href");
  if (!rawHref || rawHref.startsWith("#")) return null;
  const parsed = parseHttpUrl(rawHref);
  if (!parsed || parsed.username || parsed.password || parsed.href.length > 8192) return null;
  return parsed.href;
}

function interceptAnchorEvent(event: MouseEvent, allowedButton: number) {
  if (event.defaultPrevented || event.button !== allowedButton) return;
  const anchor = findAnchor(event);
  if (!anchor) return;
  const rawHref = anchor.getAttribute("href");
  if (!rawHref) return;

  if (rawHref.startsWith("#")) {
    event.preventDefault();
    scrollToHash(rawHref);
    return;
  }

  // Only live app frames route link clicks through the capability channel; Canvas prototypes
  // stay in preview mode and fall through to the workspace external-links handler.
  if (isPreview) return;

  const parsed = parseHttpUrl(rawHref);
  if (!parsed) return;
  event.preventDefault();
  void openExternal(parsed.href).catch(() => {});
}

// Capture-phase interception keeps sandboxed srcdoc frames alive for `#hash` links
// (which otherwise resolve against scope://app and hit CSP) and routes external links
// (including target="_blank", which sandbox otherwise silently drops) over the channel.
document.addEventListener("click", (event) => interceptAnchorEvent(event, 0), true);
document.addEventListener("auxclick", (event) => interceptAnchorEvent(event, 1), true);

if (!isPreview) {
  let hoveredPreviewHref: string | null = null;
  let focusedPreviewHref: string | null = null;
  let lastPostedPreviewHref: string | null = null;

  const syncLinkPreview = () => {
    const next = hoveredPreviewHref ?? focusedPreviewHref;
    if (next === lastPostedPreviewHref) return;
    lastPostedPreviewHref = next;
    post({ type: "scope:link-preview", href: next });
  };

  document.addEventListener(
    "mouseover",
    (event) => {
      hoveredPreviewHref = resolvePreviewHref(findAnchor(event));
      syncLinkPreview();
    },
    true,
  );
  document.addEventListener(
    "mouseout",
    (event) => {
      const related =
        event.relatedTarget instanceof Element
          ? event.relatedTarget.closest<HTMLAnchorElement>("a[href]")
          : null;
      hoveredPreviewHref = resolvePreviewHref(related);
      syncLinkPreview();
    },
    true,
  );
  document.addEventListener(
    "focusin",
    (event) => {
      focusedPreviewHref = resolvePreviewHref(findAnchor(event));
      syncLinkPreview();
    },
    true,
  );
  document.addEventListener(
    "focusout",
    (event) => {
      const related =
        event.relatedTarget instanceof Element
          ? event.relatedTarget.closest<HTMLAnchorElement>("a[href]")
          : null;
      focusedPreviewHref = resolvePreviewHref(related);
      syncLinkPreview();
    },
    true,
  );
  document.addEventListener(
    "scroll",
    () => {
      if (hoveredPreviewHref !== null) {
        hoveredPreviewHref = null;
        syncLinkPreview();
      }
    },
    true,
  );
  window.addEventListener("blur", () => {
    hoveredPreviewHref = null;
    focusedPreviewHref = null;
    syncLinkPreview();
  });
  window.addEventListener("pagehide", () => {
    hoveredPreviewHref = null;
    focusedPreviewHref = null;
    syncLinkPreview();
  });

  const nativeOpen = window.open.bind(window);
  window.open = (url?: string | URL, target?: string, features?: string) => {
    if (url !== undefined) {
      const parsed = parseHttpUrl(String(url));
      if (parsed) {
        void openExternal(parsed.href).catch(() => {});
        return null;
      }
    }
    return nativeOpen(url, target, features);
  };
}

if (windowContext.openerId !== null) {
  window.addEventListener("focus", () => post({ type: "scope:window-focus" }));
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    setTimeout(() => {
      if (!event.defaultPrevented && document.hasFocus()) {
        event.preventDefault();
        void windows.close().catch(() => {});
      }
    }, 0);
  });
}
