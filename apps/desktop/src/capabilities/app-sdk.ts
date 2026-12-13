// Live runtime SDK bundled into `dist/ui-sdk/app.js` and imported as `@scope/app`
// by live standalone app frames. Communicates with the host over postMessage stamped with
// the per-mount `channel` nonce. Preview stubs live exclusively in `app-sdk-preview.ts`.

import { createLiveAppSdk } from "./sdk/live.ts";

export { FileError } from "./sdk/vfs.ts";
export type {
  AiCompleteOptions,
  AiMessage,
  AiModelRole,
  AiRunHandle,
  AiRunOptions,
  AiRunResult,
  AiStreamEvent,
  AiToolCallSummary,
  AiUsage,
} from "./sdk/ai.ts";
export type {
  AppGitHubWorkspaceSnapshot,
  AppGitHubWorkspaceSyncStatus,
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
} from "./sdk/github-workspace.ts";
export type {
  VfsApplyResult,
  VfsBlobUrl,
  VfsChangeEvent,
  VfsEntry,
  VfsMkdirOptions,
  VfsMoveOptions,
  VfsOp,
  VfsReadRangeResult,
  VfsReadResult,
  VfsRef,
  VfsRemoveOptions,
  VfsRevision,
  VfsSnapshot,
  VfsWriteOptions,
} from "./sdk/vfs.ts";
export type { AppWindowContext, AppWindowMessage, OpenWindowOptions } from "./sdk/windows.ts";

const sdk = createLiveAppSdk();

export const isPreview = sdk.isPreview;
export const capabilities = sdk.capabilities;
export const openExternal = sdk.openExternal;
export const windows = sdk.windows;
export const vfs = sdk.vfs;
export const githubWorkspace = sdk.githubWorkspace;
export const ai = sdk.ai;
