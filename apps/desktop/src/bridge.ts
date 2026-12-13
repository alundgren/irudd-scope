import type { PromptEvent } from "@irudd-scope/protocol";
import type { PromptReply, PromptImage } from "@irudd-scope/protocol/prompts";
import type {
  PromptDesktopCommand,
  PromptDraft,
  PromptResult,
} from "./plugins/prompts/contract.ts";
import type { RetroCommand, RetroReply, RetroConfiguration } from "@irudd-scope/protocol/retro";
import type { RetroEvent } from "@irudd-scope/protocol";
import type { Artifact } from "@irudd-scope/protocol";
import type { SettingsUpdate, SettingsView } from "./settings.ts";
import type {
  ChatLayout,
  ChatPanelState,
  ChatPrefill,
  ChatProgramModels,
  ChatProgramsRequest,
} from "./plugins/canvas/chat/contract.ts";
import type { RetainedTab, TrashEntry, TrashSummary } from "./workspace/retention.ts";
import type { Tab, Workspace } from "./workspace/contract.ts";
import type { SketchpadDraft } from "./plugins/sketchpad/contract.ts";
import type { CreateAppRequest, PromotePrototypeRequest } from "./plugins/app/contract.ts";
import type {
  AbortAppAiRunRequest,
  AppAiEventEnvelope,
  AppCapabilitiesSnapshot,
  AppCapabilityChangedEvent,
  AppCapabilityLogEntry,
  AppDriveAbortEvent,
  AppDriveCommandEvent,
  AppDriveStateEvent,
  AppGitHubWorkspaceChangedEvent,
  AppLiveDriveConfirmStateRequest,
  AppLiveDriveResultRequest,
  AppLiveDriveTraceEntry,
  AppVfsApplyRequest,
  AppVfsChangedEvent,
  AppVfsDeletedChangedEvent,
  AppVfsExportRequest,
  AppVfsExportResult,
  AppVfsHistoryRequest,
  AppVfsPersonResult,
  AppVfsReadRequest,
  ConfirmAppCapabilityRequest,
  InvokeAppCapabilityRequest,
  InvokeAppCapabilityResult,
  ReadAppCapabilityLogRequest,
  RegisterAppFrameRequest,
  ReportAppWebMcpToolsRequest,
  SetAppCapabilityRequest,
  SetAppCapabilityResult,
  SetAppTabActiveRequest,
  UnregisterAppFrameRequest,
} from "./capabilities/contract.ts";
import type {
  AppDeleteCheckpointRequest,
  AppMigrationChangedEvent,
  AppMigrationRunRequest,
  AppMigrationStatus,
  AppRestoreCheckpointRequest,
  AppStagingReadRequest,
  DeleteCheckpointResult,
  MigrationApplyResult,
  MigrationDryRunResult,
  RestoreCheckpointResult,
  RevertMatchedCodeResult,
  StagingActionResult,
} from "./capabilities/migrations/contract.ts";
import type {
  VfsApplyResult,
  VfsDeletedEntry,
  VfsReadResult,
  VfsRevision,
  VfsSnapshot,
} from "./capabilities/vfs/types.ts";
import type {
  CanvasChange,
  CanvasChanged,
  CanvasSnapshot,
  CanvasStep,
  CanvasThumbnail,
  CanvasThumbnailRequest,
  CanvasToolbarState,
  CanvasWriteResult,
} from "./canvas-records/contract.ts";
import type { AgentToolStatus, SigningCertificate, UpdateStatus } from "./installation-contract.ts";
import type { RemoteStatus } from "./remote-contract.ts";
import type { MemoryStatus } from "@irudd-scope/protocol/memory";
import type {
  HarnessFileCopyRequest,
  HarnessJsonRequest,
  HarnessesState,
} from "./plugins/harnesses/contract.ts";
import type { HarnessFileReply, HarnessFileRequest } from "@irudd-scope/protocol/harnesses";
import type { SessionsReply } from "@irudd-scope/sessions/contract";
import type { SessionsReadRequest } from "./plugins/sessions/contract.ts";
import type { LibrarianView, LibrarianHumanCommand } from "@irudd-scope/protocol/librarian";
import type { SketchpadMenuAction, SketchpadMenuState } from "./menu-contract.ts";
import type {
  PullRequestsInterest,
  PullRequestsCancelReads,
  PullRequestsDetailUpdate,
} from "./plugins/pull-requests/interest.ts";
import type {
  PullRequestsExternalLink,
  PullRequestsFrame,
  PullRequestsLinkResult,
} from "./plugins/pull-requests/contract.ts";
import type {
  WorkspaceCancelReads,
  WorkspaceExternalLink,
  WorkspaceFrame,
  WorkspaceInterestPayload,
  WorkspaceLinkResult,
} from "./plugins/github-workspace/contract.ts";

export type ArtifactLibrarySnapshot = {
  artifacts: Artifact[];
  connection: "connected" | "connecting" | "offline";
  error?: string;
};
export type ArtifactContent = { artifact: Artifact; bytes: Uint8Array };
import type { TabEventEnvelope } from "./plugins/events.ts";
import type {
  FolderDropChoice,
  FolderDropPlan,
  FolderDropResult,
  FolderFileSaveResult,
  FolderFileVersionResult,
  FolderFilterResult,
  FolderListResult,
  FolderSearchResult,
  FolderTabOpened,
  FolderTransfer,
  FolderViewEvent,
} from "./plugins/folder/contract.ts";

import type {
  PullRequestsCommand,
  PullRequestsReply,
  PullRequestsRepository,
  PullRequestsEvent,
} from "@irudd-scope/protocol/pull-requests";
import type { GitHubWorkspaceEvent } from "@irudd-scope/protocol";
import type {
  WorkspaceBoardRef,
  WorkspaceCommand,
  WorkspaceReply,
  WorkspaceRepository,
} from "@irudd-scope/protocol/github-workspace";

export type ScopeBridge = {
  folderList: (input: {
    tabId: string;
    path: string;
    showIgnored: boolean;
  }) => Promise<FolderListResult>;
  folderRead: (input: {
    tabId: string;
    path: string;
    start: number;
    end: number;
  }) => Promise<{ size: number; modifiedAt: number; start: number; bytes: Uint8Array }>;
  /** Matches file paths against the filter text; empty text starts the path list. */
  folderFilter: (input: {
    tabId: string;
    text: string;
    showIgnored: boolean;
  }) => Promise<FolderFilterResult>;
  /** Searches file contents on the folder's machine. A new search cancels the tab's last one. */
  folderSearch: (input: {
    tabId: string;
    query: string;
    showIgnored: boolean;
  }) => Promise<FolderSearchResult>;
  cancelFolderSearch: (tabId: string) => Promise<void>;
  watchFolder: (tabId: string) => Promise<void>;
  unwatchFolder: (tabId: string) => Promise<void>;
  copyFolderPath: (tabId: string) => Promise<void>;
  onFolderEvent: (listener: (event: FolderViewEvent) => void) => () => void;
  onFolderTabOpened: (listener: (opened: FolderTabOpened) => void) => () => void;
  /**
   * Checks files dropped on a Folder tab. Only the preload reads their paths on this
   * computer, so the page can pass dropped File objects but never a path of its choice.
   */
  prepareFolderDrop: (input: {
    tabId: string;
    target: string;
    files: readonly File[];
  }) => Promise<FolderDropPlan>;
  startFolderDrop: (input: {
    planId: string;
    /** By clash `id`. */
    choices: Record<string, FolderDropChoice>;
  }) => Promise<FolderDropResult>;
  discardFolderDrop: (planId: string) => Promise<void>;
  /** A folder file's version, read before its text when editing starts. */
  folderFileVersion: (input: { tabId: string; path: string }) => Promise<FolderFileVersionResult>;
  /** Replaces a folder file with edited text while it still has `expectedVersion`. */
  saveFolderText: (input: {
    tabId: string;
    path: string;
    text: string;
    expectedVersion: string;
  }) => Promise<FolderFileSaveResult>;
  /** Asks where to save a folder file with the native dialog; false when cancelled. */
  saveFolderFile: (input: { tabId: string; path: string }) => Promise<boolean>;
  cancelFolderTransfer: (id: string) => Promise<void>;
  /** Shows the native menu for a file or folder in a Folder tab. */
  showFolderFileMenu: (input: { tabId: string; path: string; directory: boolean }) => Promise<void>;
  onFolderTransfer: (listener: (transfer: FolderTransfer) => void) => () => void;
  promptCommand: (input: PromptDesktopCommand) => Promise<PromptResult<PromptReply>>;
  promptImage: (input: {
    itemId: string;
    imageId: string;
  }) => Promise<{ image: PromptImage; bytes: Uint8Array }>;
  loadPromptDraft: (tabId: string) => Promise<PromptDraft | null>;
  savePromptDraft: (tabId: string, draft: PromptDraft | null) => Promise<void>;
  copyPrompt: (text: string) => Promise<void>;
  exportPromptLibrary: () => Promise<boolean>;
  onPromptsChanged: (listener: (event: PromptEvent) => void) => () => void;
  onPromptsReconnected: (listener: () => void) => () => void;
  onRetroFinishFlush: (
    listener: (request: { tabId: string; requestId: string }) => Promise<void>,
  ) => () => void;
  retroCommand: (command: RetroCommand) => Promise<RetroReply>;
  retroConfiguration: () => Promise<RetroConfiguration>;
  saveRetroConfiguration: (
    input: Omit<Extract<RetroCommand, { action: "configure" }>, "action">,
  ) => Promise<RetroConfiguration>;
  onRetroChanged: (listener: (event: RetroEvent) => void) => () => void;
  onRetroReconnected: (listener: () => void) => () => void;
  createPullRequests: (input: {
    name: string;
    title: string;
    html: string;
    repository: PullRequestsRepository;
  }) => Promise<Artifact>;
  pullRequestsCommand: (command: PullRequestsCommand) => Promise<PullRequestsReply>;
  pullRequestsInterest: (input: PullRequestsInterest) => Promise<void>;
  pullRequestsCancelReads: (input: PullRequestsCancelReads) => Promise<void>;
  onPullRequestsDetailUpdate: (listener: (event: PullRequestsDetailUpdate) => void) => () => void;
  openPullRequestsLink: (input: PullRequestsExternalLink) => Promise<void>;
  registerPullRequestsFrame: (input: PullRequestsFrame) => Promise<void>;
  unregisterPullRequestsFrame: (input: PullRequestsFrame) => Promise<void>;
  onPullRequestsLinkResult: (listener: (result: PullRequestsLinkResult) => void) => () => void;
  onPullRequestsReconnected: (listener: () => void) => () => void;
  onPullRequestsChanged: (listener: (event: PullRequestsEvent) => void) => () => void;
  createGitHubWorkspace: (input: {
    name: string;
    title: string;
    html: string;
    repository?: WorkspaceRepository;
    board?: WorkspaceBoardRef | null;
  }) => Promise<Artifact>;
  githubWorkspaceCommand: (command: WorkspaceCommand) => Promise<WorkspaceReply>;
  githubWorkspaceInterest: (input: WorkspaceInterestPayload) => Promise<void>;
  githubWorkspaceCancelReads: (input: WorkspaceCancelReads) => Promise<void>;
  openGitHubWorkspaceLink: (input: WorkspaceExternalLink) => Promise<void>;
  registerGitHubWorkspaceFrame: (input: WorkspaceFrame) => Promise<void>;
  unregisterGitHubWorkspaceFrame: (input: WorkspaceFrame) => Promise<void>;
  onGitHubWorkspaceLinkResult: (listener: (result: WorkspaceLinkResult) => void) => () => void;
  onGitHubWorkspaceReconnected: (listener: () => void) => () => void;
  onGitHubWorkspaceChanged: (listener: (event: GitHubWorkspaceEvent) => void) => () => void;
  createPlan: (input: { name: string; title: string; html: string }) => Promise<Artifact>;
  setSketchpadMenu: (state: SketchpadMenuState) => Promise<void>;
  onSketchpadMenuAction: (listener: (action: SketchpadMenuAction) => void) => () => void;
  platform: string;
  setFullscreen: (enabled: boolean) => Promise<void>;
  onFullscreenChange: (listener: (enabled: boolean) => void) => () => void;
  remotes: () => Promise<RemoteStatus[]>;
  copyMemoryDraft: (raw: string) => Promise<void>;
  openMemoryLink: (url: string) => Promise<void>;
  librarianRead: () => Promise<LibrarianView>;
  librarianHuman: (command: LibrarianHumanCommand) => Promise<LibrarianView>;
  onLibrarianChange: (listener: (state: LibrarianView) => void) => () => void;
  /** Answers at once; a scan still running is reported as `scanning`. */
  harnesses: () => Promise<HarnessesState>;
  /** Starts a scan of this computer; progress and failure arrive through onHarnessesChange. */
  scanHarnesses: () => Promise<void>;
  copyHarnessesRequest: () => Promise<void>;
  /** Copies one harness's, or the shared skill folder's, report from the latest scan. */
  copyHarnessJson: (request: HarnessJsonRequest) => Promise<void>;
  /** Reads one instruction file or SKILL.md that the latest scan lists. */
  harnessFile: (request: HarnessFileRequest) => Promise<HarnessFileReply>;
  /** Copies the current text; `changed` is true when it differs from the text shown. */
  copyHarnessFile: (request: HarnessFileCopyRequest) => Promise<{ changed: boolean }>;
  onHarnessesChange: (listener: (state: HarnessesState) => void) => () => void;
  /** Reads this computer's T3 Code threads and harness logs; nothing is stored. */
  readSessions: (request: SessionsReadRequest) => Promise<SessionsReply>;
  memory: () => Promise<MemoryStatus>;
  setMemorySyncEnabled: (enabled: boolean) => Promise<MemoryStatus>;
  chooseMemoryFolder: () => Promise<MemoryStatus>;
  setMemoryEnabled: (enabled: boolean) => Promise<MemoryStatus>;
  retryMemory: () => Promise<MemoryStatus>;
  copyMemoryRequest: (kind: "create" | "conflicts") => Promise<void>;
  onMemoryChange: (listener: (status: MemoryStatus) => void) => () => void;
  pairRemote: (url: string) => Promise<void>;
  setRemoteEnabled: (id: string, enabled: boolean) => Promise<void>;
  removeRemote: (id: string) => Promise<void>;
  retryRemoteUpdate: (id: string) => Promise<void>;
  onRemotesChange: (listener: (status: RemoteStatus[]) => void) => () => void;
  updates: () => Promise<UpdateStatus>;
  checkForUpdates: () => Promise<void>;
  cancelUpdate: () => Promise<void>;
  restartToUpdate: () => Promise<void>;
  signingCertificate: () => Promise<SigningCertificate | undefined>;
  connectSigningCertificate: (name: string) => Promise<void>;
  disconnectSigningCertificate: () => Promise<void>;
  openKeychainAccess: () => Promise<void>;
  onUpdatesChange: (listener: (status: UpdateStatus) => void) => () => void;
  agentTools: () => Promise<AgentToolStatus>;
  installCli: () => Promise<AgentToolStatus>;
  removeCli: () => Promise<AgentToolStatus>;
  installSkill: () => Promise<AgentToolStatus>;
  removeSkill: () => Promise<AgentToolStatus>;
  onAgentToolsChange: (listener: (status: AgentToolStatus) => void) => () => void;
  publishTabEvent: (event: TabEventEnvelope) => Promise<void>;
  settings: () => Promise<SettingsView>;
  providerSettings: () => Promise<SettingsView>;
  saveSettings: (input: SettingsUpdate) => Promise<SettingsView>;
  /**
   * Each installed chat program's models, for the Card chat settings: the last lists Scope has,
   * or newer ones with `refresh`.
   */
  cardChatPrograms: (input?: ChatProgramsRequest) => Promise<ChatProgramModels[]>;
  openTab: (tab: Tab, artifactRevision?: number) => Promise<Tab | null>;
  retainedTabs: () => Promise<RetainedTab[]>;
  onRetentionChanged: (listener: (tabs: RetainedTab[]) => void) => () => void;
  setTabPermanent: (id: string, permanent: boolean) => Promise<void>;
  /** Closes an open tab to the drawer, or reopens it, without saving the whole workspace. */
  setTabHidden: (id: string, hidden: boolean) => Promise<void>;
  restoreTab: (id: string) => Promise<Tab>;
  trashSummary: (entries: readonly TrashEntry[]) => Promise<TrashSummary>;
  emptyTrash: (entries: readonly TrashEntry[]) => Promise<void>;
  reportVisibleTabs: (ids: readonly string[]) => Promise<void>;
  checkTabRetention: (ids: readonly string[]) => Promise<void>;
  closeTab: (id: string) => Promise<void>;
  onTabsClosed: (listener: (ids: string[]) => void) => () => void;
  workspace: () => Promise<Workspace | null>;
  saveWorkspace: (input: Workspace) => Promise<void>;
  sketchpadDraft: (id: string) => Promise<SketchpadDraft | null>;
  saveSketchpadDraft: (id: string, draft: SketchpadDraft) => Promise<void>;
  deleteSketchpadDraft: (id: string) => Promise<void>;
  /** Creates a permanent standalone app tab backed by one empty prototype card, in Edit mode. */
  createApp: (input: CreateAppRequest) => Promise<Tab>;
  /** Atomically copies a Canvas prototype card and its visible chat history into a new app tab. */
  promotePrototypeToApp: (input: PromotePrototypeRequest) => Promise<Tab>;
  appCapabilities: (tabId: string) => Promise<AppCapabilitiesSnapshot>;
  setAppCapability: (input: SetAppCapabilityRequest) => Promise<SetAppCapabilityResult>;
  appCapabilityLog: (input: ReadAppCapabilityLogRequest) => Promise<AppCapabilityLogEntry[]>;
  registerAppFrame: (input: RegisterAppFrameRequest) => Promise<void>;
  unregisterAppFrame: (input: UnregisterAppFrameRequest) => Promise<void>;
  invokeAppCapability: (input: InvokeAppCapabilityRequest) => Promise<InvokeAppCapabilityResult>;
  confirmAppCapability: (input: ConfirmAppCapabilityRequest) => Promise<InvokeAppCapabilityResult>;
  onAppCapabilitiesChanged: (listener: (event: AppCapabilityChangedEvent) => void) => () => void;
  onAppCapabilityLogEntry: (listener: (entry: AppCapabilityLogEntry) => void) => () => void;
  onAppVfsChanged: (listener: (event: AppVfsChangedEvent) => void) => () => void;
  onAppVfsDeletedChanged: (listener: (event: AppVfsDeletedChangedEvent) => void) => () => void;
  onAppGitHubWorkspaceChanged: (
    listener: (event: AppGitHubWorkspaceChangedEvent) => void,
  ) => () => void;
  appVfsSnapshot: (tabId: string) => Promise<AppVfsPersonResult<VfsSnapshot>>;
  appVfsRecentDeletes: (tabId: string) => Promise<AppVfsPersonResult<VfsDeletedEntry[]>>;
  appVfsRead: (input: AppVfsReadRequest) => Promise<AppVfsPersonResult<VfsReadResult>>;
  appVfsHistory: (input: AppVfsHistoryRequest) => Promise<AppVfsPersonResult<VfsRevision[]>>;
  appVfsApply: (input: AppVfsApplyRequest) => Promise<AppVfsPersonResult<VfsApplyResult>>;
  appVfsExport: (input: AppVfsExportRequest) => Promise<AppVfsExportResult>;
  appMigrationStatus: (tabId: string) => Promise<AppMigrationStatus>;
  appMigrationRun: (
    input: AppMigrationRunRequest,
  ) => Promise<MigrationDryRunResult | MigrationApplyResult>;
  appMigrationRestoreCheckpoint: (
    input: AppRestoreCheckpointRequest,
  ) => Promise<RestoreCheckpointResult>;
  appMigrationDeleteCheckpoint: (
    input: AppDeleteCheckpointRequest,
  ) => Promise<DeleteCheckpointResult>;
  appMigrationRevertCode: (tabId: string) => Promise<RevertMatchedCodeResult>;
  appMigrationStagingStart: (tabId: string) => Promise<StagingActionResult>;
  appMigrationStagingRead: (
    input: AppStagingReadRequest,
  ) => Promise<AppVfsPersonResult<VfsReadResult>>;
  appMigrationStagingApply: (tabId: string) => Promise<StagingActionResult>;
  appMigrationStagingDiscard: (tabId: string) => Promise<StagingActionResult>;
  onAppMigrationChanged: (listener: (event: AppMigrationChangedEvent) => void) => () => void;
  reportAppWebMcpTools: (input: ReportAppWebMcpToolsRequest) => Promise<void>;
  sendAppDriveResult: (input: AppLiveDriveResultRequest) => Promise<void>;
  setAppDriveConfirmState: (input: AppLiveDriveConfirmStateRequest) => Promise<void>;
  stopAppDrive: (tabId: string) => Promise<boolean>;
  appDriveTrace: (tabId: string) => Promise<AppLiveDriveTraceEntry[]>;
  clearAppDriveTrace: (tabId: string) => Promise<void>;
  onAppDriveCommand: (listener: (event: AppDriveCommandEvent) => void) => () => void;
  onAppDriveAbort: (listener: (event: AppDriveAbortEvent) => void) => () => void;
  onAppDriveState: (listener: (event: AppDriveStateEvent) => void) => () => void;
  onAppDriveTrace: (listener: (entry: AppLiveDriveTraceEntry) => void) => () => void;
  abortAppAiRun: (input: AbortAppAiRunRequest) => Promise<boolean>;
  setAppTabActive: (input: SetAppTabActiveRequest) => Promise<void>;
  onAppAiEvent: (listener: (envelope: AppAiEventEnvelope) => void) => () => void;
  canvasRead: (tabId: string) => Promise<CanvasSnapshot | null>;
  canvasChange: (change: CanvasChange) => Promise<CanvasWriteResult>;
  /** Undoes or redoes the person's own latest step on the board or in one card. */
  canvasStep: (step: CanvasStep) => Promise<CanvasWriteResult>;
  /** Reserves new record IDs, so an editor can show a new record before main confirms it. */
  canvasIds: (input: { tabId: string; count: number }) => Promise<string[]>;
  /**
   * A card's board thumbnail, captured offscreen from its saved content and kept by main, or
   * null when its type has none or it shows nothing.
   */
  canvasThumbnail: (input: CanvasThumbnailRequest) => Promise<CanvasThumbnail | null>;
  /** Whether the unified canvas toolbar is stowed, or null for the default (expanded). */
  canvasToolbar: () => Promise<CanvasToolbarState | null>;
  saveCanvasToolbar: (toolbar: CanvasToolbarState | null) => Promise<void>;
  /** Saved width and visibility of the card editor's chat sidebar, or null for defaults. */
  canvasChatPanel: () => Promise<ChatPanelState | null>;
  saveCanvasChatPanel: (panel: ChatPanelState | null) => Promise<void>;
  onCanvasChatPanel: (listener: (panel: ChatPanelState) => void) => () => void;
  /** Tells main where the open card editor keeps room for the chat panel, or that it has none. */
  chatLayout: (layout: ChatLayout) => Promise<void>;
  /** Pre-fills the chat composer draft for a card without sending a message automatically. */
  chatPrefill: (prefill: ChatPrefill) => Promise<void>;
  onCanvasChanged: (listener: (event: CanvasChanged) => void) => () => void;
  onBeforeClose: (listener: () => Promise<void>) => () => void;
  artifactLibrary: () => Promise<ArtifactLibrarySnapshot>;
  content: (id: string, revision: number) => Promise<ArtifactContent>;
  download: (id: string, revision: number) => Promise<boolean>;
  onArtifactLibraryChange: (listener: (snapshot: ArtifactLibrarySnapshot) => void) => () => void;
};

declare global {
  interface Window {
    scope: ScopeBridge;
  }
}
