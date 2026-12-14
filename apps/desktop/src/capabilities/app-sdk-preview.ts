// Preview runtime SDK bundled into `dist/ui-sdk/app-preview.js` and mapped as `@scope/app`
// at HTML assembly time for Canvas prototype previews and offscreen runs. Bundles ephemeral
// `MemoryVfs`, deterministic GitHub workspace fixtures, and `{ preview: true }` AI stubs
// without posting capability calls to a host.

import { createPreviewAppSdk } from "./sdk/preview.ts";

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

const sdk = createPreviewAppSdk();

export const isPreview = sdk.isPreview;
export const capabilities = sdk.capabilities;
export const openExternal = sdk.openExternal;
export const windows = sdk.windows;
export const vfs = sdk.vfs;
export const githubWorkspace = sdk.githubWorkspace;
export const ai = sdk.ai;
