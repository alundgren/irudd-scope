import type { BrowserWindow } from "electron";
import type { AppWindowTools } from "@irudd-scope/protocol/apps";
import type { DesktopStore } from "../../desktop-store.ts";
import type { ArtifactStore } from "../../library/store.ts";
import type { Workspace } from "../../workspace/contract.ts";
import type { OpenRouterAiClient } from "../ai/openrouter.ts";
import type { AppVfsToolCaller } from "../ai/tool-dispatch.ts";
import type {
  AbortAppAiRunRequest,
  ConfirmAppCapabilityRequest,
  InvokeAppCapabilityResult,
} from "../contract.ts";
import type { GitHubWorkspaceSync } from "../github-workspace/sync.ts";
import type { LiveDriveExecuteInput, LiveDriveExecuteResult } from "../live-drive.ts";
import type { CapabilityLogInput, CapabilityProvider } from "../provider.ts";
import type { CapabilityId } from "../registry.ts";
import { createAiProvider } from "./ai.ts";
import { createExternalLinksProvider } from "./external-links.ts";
import { createGitHubWorkspaceProvider } from "./github-workspace.ts";
import { createVfsProvider } from "./vfs.ts";
import { createWebSearchProvider } from "./web-search.ts";
import { createWindowsProvider } from "./windows.ts";

export type DefaultCapabilityProvidersDeps = {
  readonly window: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly store?: DesktopStore;
  readonly workspace: () => Promise<Workspace>;
  readonly githubWorkspaceSync?: GitHubWorkspaceSync;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly openRouter?: OpenRouterAiClient;
  readonly now: () => number;
  readonly githubSyncCooldownMs?: number;
  readonly aiToolTimeoutMs?: number;
  readonly isActiveTab: (tabId: string) => boolean;
  readonly hasRegisteredTabFrame: (tabId: string) => boolean;
  readonly clearNonMainFrames: (tabId: string) => void;
  readonly callAppVfsTool: AppVfsToolCaller;
  readonly listWindowWebMcpTools: (tabId: string, windowId: string) => AppWindowTools | undefined;
  readonly executeWebMcpTool: (
    input: Omit<LiveDriveExecuteInput, "availableScreens">,
  ) => Promise<LiveDriveExecuteResult>;
  readonly recordLog: (entry: CapabilityLogInput) => Promise<void>;
};

export type RegisteredCapabilityProviders = {
  readonly providers: Map<CapabilityId, CapabilityProvider>;
  readonly abortAiRun: (input: AbortAppAiRunRequest) => boolean;
  readonly confirmExternalLink: (
    input: ConfirmAppCapabilityRequest,
  ) => Promise<InvokeAppCapabilityResult>;
};

export function createDefaultCapabilityProviders(
  deps: DefaultCapabilityProvidersDeps,
): RegisteredCapabilityProviders {
  const externalLinks = createExternalLinksProvider({
    artifacts: deps.artifacts,
    openExternal: deps.openExternal,
    recordLog: deps.recordLog,
  });
  const ai = createAiProvider({
    window: deps.window,
    artifacts: deps.artifacts,
    store: deps.store,
    isActiveTab: deps.isActiveTab,
    callAppVfsTool: deps.callAppVfsTool,
    listWindowWebMcpTools: deps.listWindowWebMcpTools,
    executeWebMcpTool: deps.executeWebMcpTool,
    recordLog: deps.recordLog,
    ...(deps.openRouter ? { openRouter: deps.openRouter } : {}),
    now: deps.now,
    ...(deps.aiToolTimeoutMs !== undefined ? { aiToolTimeoutMs: deps.aiToolTimeoutMs } : {}),
  });

  const list: readonly CapabilityProvider[] = [
    externalLinks.provider,
    createWindowsProvider({
      artifacts: deps.artifacts,
      recordLog: deps.recordLog,
      clearNonMainFrames: deps.clearNonMainFrames,
    }),
    createVfsProvider({
      window: deps.window,
      artifacts: deps.artifacts,
      workspace: deps.workspace,
      recordLog: deps.recordLog,
    }),
    createGitHubWorkspaceProvider({
      window: deps.window,
      artifacts: deps.artifacts,
      githubWorkspaceSync: deps.githubWorkspaceSync,
      hasRegisteredTabFrame: deps.hasRegisteredTabFrame,
      recordLog: deps.recordLog,
      now: deps.now,
      syncCooldownMs: deps.githubSyncCooldownMs,
    }),
    ai.provider,
    createWebSearchProvider({
      recordLog: deps.recordLog,
      clearWebSearchCacheForTab: ai.clearWebSearchCacheForTab,
      clearAllWebSearchCache: ai.clearAllWebSearchCache,
    }),
  ];

  const providers = new Map<CapabilityId, CapabilityProvider>();
  for (const provider of list) {
    providers.set(provider.id, provider);
  }

  return {
    providers,
    abortAiRun: ai.abortRun,
    confirmExternalLink: externalLinks.confirm,
  };
}
