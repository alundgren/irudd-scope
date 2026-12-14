import type { AiModelRole } from "../ai/config.ts";
import type { AppAiRunResult, AppAiStreamEvent } from "../contract.ts";
import {
  createPreviewGitHubWorkspaceSnapshot,
  type AppGitHubWorkspaceSnapshot,
} from "../github-workspace/types.ts";
import type { VfsCallTransport } from "../vfs/client.ts";
import { dispatchVfsMethod } from "../vfs/dispatch.ts";
import { MemoryVfs } from "../vfs/memory.ts";
import { ensureFrameWebMcpRegistry } from "../webmcp.ts";
import {
  attachAiHandle,
  createAiEventQueue,
  type AiCompleteOptions,
  type AiRunHandle,
  type AiRunOptions,
  type AppAiClient,
} from "./ai.ts";
import { createPreviewExternalLinks } from "./external-links.ts";
import type { AppGitHubWorkspaceClient } from "./github-workspace.ts";
import { createStaticCapabilities, deepFreeze, readPrototypeData } from "./rpc.ts";
import { createVfsSdk } from "./vfs.ts";
import { createPreviewWindows } from "./windows.ts";

const PREVIEW_GITHUB_ERROR = "GitHub workspace is not connected in preview.";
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

function createPreviewAi(): AppAiClient {
  function startPreviewRequest(options: AiRunOptions): AiRunHandle {
    const queue = createAiEventQueue();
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

  return Object.freeze({
    run(options: AiRunOptions): AiRunHandle {
      return startPreviewRequest(options);
    },
    complete(options: AiCompleteOptions): Promise<AppAiRunResult> {
      return startPreviewRequest(options);
    },
  });
}

export function createPreviewAppSdk() {
  ensureFrameWebMcpRegistry();
  const capabilities = createStaticCapabilities();
  const { openExternal } = createPreviewExternalLinks();
  const windows = createPreviewWindows();

  let previewVfsInstance: MemoryVfs | null = null;
  function previewVfs(): MemoryVfs {
    if (!previewVfsInstance) {
      previewVfsInstance = new MemoryVfs();
      const seed = readPrototypeData("vfs");
      if (seed !== undefined) previewVfsInstance.seed(seed);
    }
    return previewVfsInstance;
  }

  const vfsTransport: VfsCallTransport = <T>(method: string, args: unknown): Promise<T> =>
    dispatchVfsMethod(previewVfs(), method, args, { author: "app" }) as Promise<T>;
  const vfs = createVfsSdk(vfsTransport, (listener) => previewVfs().watch(listener));

  let previewGitHubSnapshotCache: AppGitHubWorkspaceSnapshot | null = null;
  function previewGitHubSnapshot(): AppGitHubWorkspaceSnapshot {
    if (!previewGitHubSnapshotCache) {
      previewGitHubSnapshotCache = deepFreeze(
        createPreviewGitHubWorkspaceSnapshot(readPrototypeData("githubWorkspace")),
      );
    }
    return previewGitHubSnapshotCache;
  }

  const githubWorkspace: AppGitHubWorkspaceClient = Object.freeze({
    async snapshot(): Promise<AppGitHubWorkspaceSnapshot> {
      return previewGitHubSnapshot();
    },
    watch(listener: (snapshot: AppGitHubWorkspaceSnapshot) => void): () => void {
      try {
        listener(previewGitHubSnapshot());
      } catch (error) {
        console.error(error);
      }
      return () => {};
    },
    async sync(): Promise<AppGitHubWorkspaceSnapshot> {
      throw new Error(PREVIEW_GITHUB_ERROR);
    },
    async prDetail() {
      throw new Error(PREVIEW_GITHUB_ERROR);
    },
    async loadPrDetails() {
      throw new Error(PREVIEW_GITHUB_ERROR);
    },
    async issueDetail() {
      throw new Error(PREVIEW_GITHUB_ERROR);
    },
  });

  const ai = createPreviewAi();

  return {
    isPreview: true as const,
    capabilities,
    openExternal,
    windows,
    vfs,
    githubWorkspace,
    ai,
  };
}
