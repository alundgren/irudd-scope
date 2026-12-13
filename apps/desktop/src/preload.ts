import type { PromptEvent } from "@irudd-scope/protocol";
import type { RetroEvent } from "@irudd-scope/protocol";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { ScopeBridge, ArtifactLibrarySnapshot } from "./bridge.ts";
import type { AgentToolStatus, UpdateStatus } from "./installation-contract.ts";
import type { RetainedTab } from "./workspace/retention.ts";
import type { RemoteStatus } from "./remote-contract.ts";
import type { MemoryStatus } from "@irudd-scope/protocol/memory";
import type { SketchpadMenuAction } from "./menu-contract.ts";

import type { PullRequestsEvent } from "@irudd-scope/protocol/pull-requests";
import type { PullRequestsDetailUpdate } from "./plugins/pull-requests/interest.ts";
import type { PullRequestsLinkResult } from "./plugins/pull-requests/contract.ts";
import type { GitHubWorkspaceEvent } from "@irudd-scope/protocol";
import type { WorkspaceLinkResult } from "./plugins/github-workspace/contract.ts";

const retroFinishListeners = new Set<Parameters<ScopeBridge["onRetroFinishFlush"]>[0]>();
ipcRenderer.on(
  "scope:retro-finish-flush",
  (_event, request: { tabId: string; requestId: string }) => {
    void Promise.all(
      [...retroFinishListeners].map((listener) => Promise.resolve().then(() => listener(request))),
    )
      .then(
        () => ipcRenderer.invoke("scope:retro-finish-flushed", { ...request, success: true }),
        (error: unknown) =>
          ipcRenderer.invoke("scope:retro-finish-flushed", {
            ...request,
            success: false,
            error: (error instanceof Error
              ? error.message
              : "Could not save retrospective edits."
            ).slice(0, 1024),
          }),
      )
      .catch(() => {});
  },
);
function subscribe<T>(channel: string, listener: (value: T) => void) {
  const receive = (_event: unknown, value: T) => listener(value);
  ipcRenderer.on(channel, receive);
  return () => {
    ipcRenderer.removeListener(channel, receive);
  };
}
const bridge: ScopeBridge = {
  folderList: (input) => ipcRenderer.invoke("scope:folder-list", input),
  folderRead: (input) => ipcRenderer.invoke("scope:folder-read", input),
  folderFilter: (input) => ipcRenderer.invoke("scope:folder-filter", input),
  folderSearch: (input) => ipcRenderer.invoke("scope:folder-search", input),
  cancelFolderSearch: (tabId) => ipcRenderer.invoke("scope:folder-search-cancel", tabId),
  watchFolder: (tabId) => ipcRenderer.invoke("scope:folder-watch", tabId),
  unwatchFolder: (tabId) => ipcRenderer.invoke("scope:folder-unwatch", tabId),
  copyFolderPath: (tabId) => ipcRenderer.invoke("scope:folder-copy-path", tabId),
  onFolderEvent: (listener) => subscribe("scope:folder-event", listener),
  onFolderTabOpened: (listener) => subscribe("scope:folder-tab-opened", listener),
  prepareFolderDrop: ({ tabId, target, files }) =>
    ipcRenderer.invoke("scope:folder-drop-prepare", {
      tabId,
      target,
      // Files that did not come from this computer, such as ones built by a page, have no path.
      paths: [...files].map((file) => (file instanceof File ? webUtils.getPathForFile(file) : "")),
    }),
  startFolderDrop: (input) => ipcRenderer.invoke("scope:folder-drop-start", input),
  discardFolderDrop: (planId) => ipcRenderer.invoke("scope:folder-drop-discard", planId),
  folderFileVersion: (input) => ipcRenderer.invoke("scope:folder-file-version", input),
  saveFolderText: (input) => ipcRenderer.invoke("scope:folder-file-save", input),
  saveFolderFile: (input) => ipcRenderer.invoke("scope:folder-save", input),
  cancelFolderTransfer: (id) => ipcRenderer.invoke("scope:folder-transfer-cancel", id),
  showFolderFileMenu: (input) => ipcRenderer.invoke("scope:folder-file-menu", input),
  onFolderTransfer: (listener) => subscribe("scope:folder-transfer", listener),
  promptCommand: (input) => ipcRenderer.invoke("scope:prompt-command", input),
  promptImage: (input) => ipcRenderer.invoke("scope:prompt-image", input),
  loadPromptDraft: (tabId) => ipcRenderer.invoke("scope:load-prompt-draft", tabId),
  savePromptDraft: (tabId, draft) =>
    ipcRenderer.invoke("scope:save-prompt-draft", { tabId, draft }),
  copyPrompt: (text) => ipcRenderer.invoke("scope:copy-prompt", text),
  exportPromptLibrary: () => ipcRenderer.invoke("scope:export-prompt-library"),
  onPromptsChanged: (listener) => {
    const receive = (_event: unknown, event: PromptEvent) => listener(event);
    ipcRenderer.on("scope:prompts-changed", receive);
    return () => ipcRenderer.removeListener("scope:prompts-changed", receive);
  },
  onPromptsReconnected: (listener) => {
    const receive = () => listener();
    ipcRenderer.on("scope:prompts-reconnected", receive);
    return () => ipcRenderer.removeListener("scope:prompts-reconnected", receive);
  },
  onRetroFinishFlush: (listener) => {
    retroFinishListeners.add(listener);
    return () => {
      retroFinishListeners.delete(listener);
    };
  },
  retroCommand: (input) => ipcRenderer.invoke("scope:retro-command", input),
  retroConfiguration: () => ipcRenderer.invoke("scope:retro-configuration"),
  saveRetroConfiguration: (input) => ipcRenderer.invoke("scope:save-retro-configuration", input),
  onRetroChanged: (listener) => {
    const receive = (_event: unknown, event: RetroEvent) => listener(event);
    ipcRenderer.on("scope:retro-changed", receive);
    return () => ipcRenderer.removeListener("scope:retro-changed", receive);
  },
  onRetroReconnected: (listener) => {
    const receive = () => listener();
    ipcRenderer.on("scope:retro-reconnected", receive);
    return () => ipcRenderer.removeListener("scope:retro-reconnected", receive);
  },
  createPullRequests: (input) => ipcRenderer.invoke("scope:create-pull-requests", input),
  pullRequestsCommand: (input) => ipcRenderer.invoke("scope:pull-requests-command", input),
  pullRequestsInterest: (input) => ipcRenderer.invoke("scope:pull-requests-interest", input),
  pullRequestsCancelReads: (input) => ipcRenderer.invoke("scope:pull-requests-cancel-reads", input),
  onPullRequestsDetailUpdate: (listener) => {
    const receive = (_event: unknown, event: PullRequestsDetailUpdate) => listener(event);
    ipcRenderer.on("scope:pull-requests-detail-update", receive);
    return () => ipcRenderer.removeListener("scope:pull-requests-detail-update", receive);
  },
  openPullRequestsLink: (input) => ipcRenderer.invoke("scope:open-pull-requests-link", input),
  registerPullRequestsFrame: (input) =>
    ipcRenderer.invoke("scope:register-pull-requests-frame", input),
  unregisterPullRequestsFrame: (input) =>
    ipcRenderer.invoke("scope:unregister-pull-requests-frame", input),
  onPullRequestsLinkResult: (listener) => {
    const receive = (_event: unknown, result: PullRequestsLinkResult) => listener(result);
    ipcRenderer.on("scope:pull-requests-link-result", receive);
    return () => ipcRenderer.removeListener("scope:pull-requests-link-result", receive);
  },
  onPullRequestsReconnected: (listener) => {
    const receive = () => listener();
    ipcRenderer.on("scope:pull-requests-reconnected", receive);
    return () => ipcRenderer.removeListener("scope:pull-requests-reconnected", receive);
  },
  onPullRequestsChanged: (listener) => {
    const receive = (_event: unknown, event: PullRequestsEvent) => listener(event);
    ipcRenderer.on("scope:pull-requests-changed", receive);
    return () => ipcRenderer.removeListener("scope:pull-requests-changed", receive);
  },
  createGitHubWorkspace: (input) => ipcRenderer.invoke("scope:create-github-workspace", input),
  githubWorkspaceCommand: (input) => ipcRenderer.invoke("scope:github-workspace-command", input),
  githubWorkspaceInterest: (input) => ipcRenderer.invoke("scope:github-workspace-interest", input),
  githubWorkspaceCancelReads: (input) =>
    ipcRenderer.invoke("scope:github-workspace-cancel-reads", input),
  openGitHubWorkspaceLink: (input) => ipcRenderer.invoke("scope:open-github-workspace-link", input),
  registerGitHubWorkspaceFrame: (input) =>
    ipcRenderer.invoke("scope:register-github-workspace-frame", input),
  unregisterGitHubWorkspaceFrame: (input) =>
    ipcRenderer.invoke("scope:unregister-github-workspace-frame", input),
  onGitHubWorkspaceLinkResult: (listener) => {
    const receive = (_event: unknown, result: WorkspaceLinkResult) => listener(result);
    ipcRenderer.on("scope:github-workspace-link-result", receive);
    return () => ipcRenderer.removeListener("scope:github-workspace-link-result", receive);
  },
  onGitHubWorkspaceReconnected: (listener) => {
    const receive = () => listener();
    ipcRenderer.on("scope:github-workspace-reconnected", receive);
    return () => ipcRenderer.removeListener("scope:github-workspace-reconnected", receive);
  },
  onGitHubWorkspaceChanged: (listener) => {
    const receive = (_event: unknown, event: GitHubWorkspaceEvent) => listener(event);
    ipcRenderer.on("scope:github-workspace-changed", receive);
    return () => ipcRenderer.removeListener("scope:github-workspace-changed", receive);
  },
  createPlan: (input) => ipcRenderer.invoke("scope:create-plan", input),
  setSketchpadMenu: (state) => ipcRenderer.invoke("scope:set-sketchpad-menu", state),
  onSketchpadMenuAction: (listener) => {
    const receive = (_event: unknown, action: SketchpadMenuAction) => listener(action);
    ipcRenderer.on("scope:sketchpad-menu-action", receive);
    return () => ipcRenderer.removeListener("scope:sketchpad-menu-action", receive);
  },
  platform: process.platform,
  setFullscreen: (enabled) => ipcRenderer.invoke("scope:set-fullscreen", enabled),
  onFullscreenChange: (listener) => {
    const receive = (_event: unknown, enabled: boolean) => listener(enabled);
    ipcRenderer.on("scope:fullscreen-changed", receive);
    return () => ipcRenderer.removeListener("scope:fullscreen-changed", receive);
  },
  remotes: () => ipcRenderer.invoke("scope:remotes"),
  copyMemoryDraft: (raw) => ipcRenderer.invoke("scope:copy-memory-draft", raw),
  openMemoryLink: (url) => ipcRenderer.invoke("scope:open-memory-link", url),
  librarianRead: () => ipcRenderer.invoke("scope:librarian-read"),
  librarianHuman: (command) => ipcRenderer.invoke("scope:librarian-human", command),
  onLibrarianChange: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) =>
      listener(state);
    ipcRenderer.on("scope:librarian-changed", receive);
    return () => ipcRenderer.removeListener("scope:librarian-changed", receive);
  },
  harnesses: () => ipcRenderer.invoke("scope:harnesses"),
  scanHarnesses: () => ipcRenderer.invoke("scope:scan-harnesses"),
  copyHarnessesRequest: () => ipcRenderer.invoke("scope:copy-harnesses-request"),
  copyHarnessJson: (request) => ipcRenderer.invoke("scope:copy-harness-json", request),
  harnessFile: (request) => ipcRenderer.invoke("scope:harness-file", request),
  copyHarnessFile: (request) => ipcRenderer.invoke("scope:copy-harness-file", request),
  onHarnessesChange: (listener) => subscribe("scope:harnesses-changed", listener),
  readSessions: (request) => ipcRenderer.invoke("scope:sessions-read", request),
  memory: () => ipcRenderer.invoke("scope:memory"),
  setMemorySyncEnabled: (enabled) => ipcRenderer.invoke("scope:set-memory-sync-enabled", enabled),
  chooseMemoryFolder: () => ipcRenderer.invoke("scope:choose-memory-folder"),
  setMemoryEnabled: (enabled) => ipcRenderer.invoke("scope:set-memory-enabled", enabled),
  retryMemory: () => ipcRenderer.invoke("scope:retry-memory"),
  copyMemoryRequest: (kind) => ipcRenderer.invoke("scope:copy-memory-request", kind),
  onMemoryChange: (listener) => {
    const receive = (_event: unknown, status: MemoryStatus) => listener(status);
    ipcRenderer.on("scope:memory-changed", receive);
    return () => ipcRenderer.removeListener("scope:memory-changed", receive);
  },
  pairRemote: (url) => ipcRenderer.invoke("scope:pair-remote", url),
  setRemoteEnabled: (id, enabled) =>
    ipcRenderer.invoke("scope:set-remote-enabled", { id, enabled }),
  removeRemote: (id) => ipcRenderer.invoke("scope:remove-remote", id),
  retryRemoteUpdate: (id) => ipcRenderer.invoke("scope:retry-remote-update", id),
  onRemotesChange: (listener) => {
    const receive = (_event: unknown, status: RemoteStatus[]) => listener(status);
    ipcRenderer.on("scope:remotes-changed", receive);
    return () => {
      ipcRenderer.removeListener("scope:remotes-changed", receive);
    };
  },
  updates: () => ipcRenderer.invoke("scope:updates"),
  checkForUpdates: () => ipcRenderer.invoke("scope:check-for-updates"),
  cancelUpdate: () => ipcRenderer.invoke("scope:cancel-update"),
  restartToUpdate: () => ipcRenderer.invoke("scope:restart-to-update"),
  signingCertificate: () => ipcRenderer.invoke("scope:signing-certificate"),
  connectSigningCertificate: (name) =>
    ipcRenderer.invoke("scope:connect-signing-certificate", name),
  disconnectSigningCertificate: () => ipcRenderer.invoke("scope:disconnect-signing-certificate"),
  openKeychainAccess: () => ipcRenderer.invoke("scope:open-keychain-access"),
  onUpdatesChange: (listener) => {
    const receive = (_event: unknown, status: UpdateStatus) => listener(status);
    ipcRenderer.on("scope:updates-changed", receive);
    return () => {
      ipcRenderer.removeListener("scope:updates-changed", receive);
    };
  },
  agentTools: () => ipcRenderer.invoke("scope:agent-tools"),
  installCli: () => ipcRenderer.invoke("scope:install-cli"),
  removeCli: () => ipcRenderer.invoke("scope:remove-cli"),
  installSkill: () => ipcRenderer.invoke("scope:install-skill"),
  removeSkill: () => ipcRenderer.invoke("scope:remove-skill"),
  onAgentToolsChange: (listener) => {
    const receive = (_event: unknown, status: AgentToolStatus) => listener(status);
    ipcRenderer.on("scope:agent-tools-changed", receive);
    return () => {
      ipcRenderer.removeListener("scope:agent-tools-changed", receive);
    };
  },
  publishTabEvent: (event) => ipcRenderer.invoke("scope:publish-tab-event", event),
  settings: () => ipcRenderer.invoke("scope:settings"),
  providerSettings: () => ipcRenderer.invoke("scope:provider-settings"),
  saveSettings: (input) => ipcRenderer.invoke("scope:save-settings", input),
  cardChatPrograms: (input) => ipcRenderer.invoke("scope:card-chat-programs", input),
  openTab: (tab, artifactRevision) =>
    ipcRenderer.invoke("scope:open-tab", { tab, artifactRevision }),
  retainedTabs: () => ipcRenderer.invoke("scope:retained-tabs"),
  onRetentionChanged: (listener) => {
    const receive = (_event: unknown, tabs: RetainedTab[]) => listener(tabs);
    ipcRenderer.on("scope:retention-changed", receive);
    return () => ipcRenderer.removeListener("scope:retention-changed", receive);
  },
  setTabPermanent: (id, permanent) =>
    ipcRenderer.invoke("scope:set-tab-permanent", { id, permanent }),
  setTabHidden: (id, hidden) => ipcRenderer.invoke("scope:set-tab-hidden", { id, hidden }),
  restoreTab: (id) => ipcRenderer.invoke("scope:restore-tab", id),
  trashSummary: (entries) => ipcRenderer.invoke("scope:trash-summary", entries),
  emptyTrash: (entries) => ipcRenderer.invoke("scope:empty-trash", entries),
  reportVisibleTabs: (ids) => ipcRenderer.invoke("scope:visible-tabs", ids),
  checkTabRetention: (ids) => ipcRenderer.invoke("scope:check-tab-retention", ids),
  closeTab: (id) => ipcRenderer.invoke("scope:close-tab", id),
  onTabsClosed: (listener) => {
    const receive = (_event: unknown, ids: string[]) => listener(ids);
    ipcRenderer.on("scope:tabs-closed", receive);
    return () => {
      ipcRenderer.removeListener("scope:tabs-closed", receive);
    };
  },
  workspace: () => ipcRenderer.invoke("scope:workspace"),
  saveWorkspace: (input) => ipcRenderer.invoke("scope:save-workspace", input),
  sketchpadDraft: (id) => ipcRenderer.invoke("scope:sketchpad-draft", id),
  saveSketchpadDraft: (id, draft) =>
    ipcRenderer.invoke("scope:save-sketchpad-draft", { id, draft }),
  deleteSketchpadDraft: (id) => ipcRenderer.invoke("scope:delete-sketchpad-draft", id),
  createApp: (input) => ipcRenderer.invoke("scope:create-app", input),
  promotePrototypeToApp: (input) => ipcRenderer.invoke("scope:promote-prototype-to-app", input),
  appCapabilities: (tabId) => ipcRenderer.invoke("scope:app-capabilities-read", { tabId }),
  setAppCapability: (input) => ipcRenderer.invoke("scope:app-capabilities-set", input),
  appCapabilityLog: (input) => ipcRenderer.invoke("scope:app-capability-log", input),
  registerAppFrame: (input) => ipcRenderer.invoke("scope:app-register-frame", input),
  unregisterAppFrame: (input) => ipcRenderer.invoke("scope:app-unregister-frame", input),
  invokeAppCapability: (input) => ipcRenderer.invoke("scope:app-capability-invoke", input),
  confirmAppCapability: (input) => ipcRenderer.invoke("scope:app-capability-confirm", input),
  onAppCapabilitiesChanged: (listener) => subscribe("scope:app-capabilities-changed", listener),
  onAppCapabilityLogEntry: (listener) => subscribe("scope:app-capability-log-entry", listener),
  onAppVfsChanged: (listener) => subscribe("scope:app-vfs-changed", listener),
  onAppVfsDeletedChanged: (listener) => subscribe("scope:app-vfs-deleted-changed", listener),
  onAppGitHubWorkspaceChanged: (listener) =>
    subscribe("scope:app-github-workspace-changed", listener),
  appVfsSnapshot: (tabId) => ipcRenderer.invoke("scope:app-vfs-snapshot", { tabId }),
  appVfsRecentDeletes: (tabId) => ipcRenderer.invoke("scope:app-vfs-recent-deletes", { tabId }),
  appVfsRead: (input) => ipcRenderer.invoke("scope:app-vfs-read", input),
  appVfsHistory: (input) => ipcRenderer.invoke("scope:app-vfs-history", input),
  appVfsApply: (input) => ipcRenderer.invoke("scope:app-vfs-apply", input),
  appVfsExport: (input) => ipcRenderer.invoke("scope:app-vfs-export", input),
  appMigrationStatus: (tabId) => ipcRenderer.invoke("scope:app-migration-status", { tabId }),
  appMigrationRun: (input) => ipcRenderer.invoke("scope:app-migration-run", input),
  appMigrationRestoreCheckpoint: (input) =>
    ipcRenderer.invoke("scope:app-migration-restore-checkpoint", input),
  appMigrationDeleteCheckpoint: (input) =>
    ipcRenderer.invoke("scope:app-migration-delete-checkpoint", input),
  appMigrationRevertCode: (tabId) =>
    ipcRenderer.invoke("scope:app-migration-revert-code", { tabId }),
  appMigrationStagingStart: (tabId) =>
    ipcRenderer.invoke("scope:app-migration-staging-start", { tabId }),
  appMigrationStagingRead: (input) => ipcRenderer.invoke("scope:app-migration-staging-read", input),
  appMigrationStagingApply: (tabId) =>
    ipcRenderer.invoke("scope:app-migration-staging-apply", { tabId }),
  appMigrationStagingDiscard: (tabId) =>
    ipcRenderer.invoke("scope:app-migration-staging-discard", { tabId }),
  onAppMigrationChanged: (listener) => subscribe("scope:app-migration-changed", listener),
  reportAppWebMcpTools: (input) => ipcRenderer.invoke("scope:app-webmcp-tools", input),
  sendAppDriveResult: (input) => ipcRenderer.invoke("scope:app-drive-result", input),
  setAppDriveConfirmState: (input) => ipcRenderer.invoke("scope:app-drive-confirm-state", input),
  stopAppDrive: (tabId) => ipcRenderer.invoke("scope:app-drive-stop", { tabId }),
  appDriveTrace: (tabId) => ipcRenderer.invoke("scope:app-drive-trace-read", { tabId }),
  clearAppDriveTrace: (tabId) => ipcRenderer.invoke("scope:app-drive-trace-clear", { tabId }),
  onAppDriveCommand: (listener) => subscribe("scope:app-drive-command", listener),
  onAppDriveAbort: (listener) => subscribe("scope:app-drive-abort", listener),
  onAppDriveState: (listener) => subscribe("scope:app-drive-state", listener),
  onAppDriveTrace: (listener) => subscribe("scope:app-drive-trace", listener),
  abortAppAiRun: (input) => ipcRenderer.invoke("scope:app-ai-abort", input),
  setAppTabActive: (input) => ipcRenderer.invoke("scope:app-set-active-tab", input),
  onAppAiEvent: (listener) => subscribe("scope:app-ai-event", listener),
  canvasRead: (tabId) => ipcRenderer.invoke("scope:canvas-read", tabId),
  canvasChange: (change) => ipcRenderer.invoke("scope:canvas-change", change),
  canvasStep: (step) => ipcRenderer.invoke("scope:canvas-step", step),
  canvasIds: (input) => ipcRenderer.invoke("scope:canvas-ids", input),
  canvasThumbnail: (input) => ipcRenderer.invoke("scope:canvas-thumbnail", input),
  canvasToolbar: () => ipcRenderer.invoke("scope:canvas-toolbar"),
  saveCanvasToolbar: (toolbar) => ipcRenderer.invoke("scope:save-canvas-toolbar", toolbar),
  canvasChatPanel: () => ipcRenderer.invoke("scope:canvas-chat-panel"),
  saveCanvasChatPanel: (panel) => ipcRenderer.invoke("scope:save-canvas-chat-panel", panel),
  onCanvasChatPanel: (listener) => subscribe("scope:canvas-chat-panel", listener),
  chatLayout: (layout) => ipcRenderer.invoke("scope:chat-layout", layout),
  chatPrefill: (prefill) => ipcRenderer.invoke("scope:chat-prefill", prefill),
  onCanvasChanged: (listener) => subscribe("scope:canvas-changed", listener),
  onBeforeClose: (listener) => {
    const flush = () => {
      void listener().then(
        () => ipcRenderer.invoke("scope:close-ready", true),
        () => ipcRenderer.invoke("scope:close-ready", false),
      );
    };
    ipcRenderer.on("scope:before-close", flush);
    return () => {
      ipcRenderer.removeListener("scope:before-close", flush);
    };
  },
  artifactLibrary: () => ipcRenderer.invoke("scope:artifact-library"),
  content: (id, revision) => ipcRenderer.invoke("scope:content", { id, revision }),
  download: (id, revision) => ipcRenderer.invoke("scope:download", { id, revision }),
  onArtifactLibraryChange: (listener) => {
    const receive = (_event: unknown, snapshot: ArtifactLibrarySnapshot) => listener(snapshot);
    ipcRenderer.on("scope:artifact-library-changed", receive);
    return () => {
      ipcRenderer.removeListener("scope:artifact-library-changed", receive);
    };
  },
};
contextBridge.exposeInMainWorld("scope", bridge);
