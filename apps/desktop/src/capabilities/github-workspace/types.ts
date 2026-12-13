import type {
  WorkspaceBoard,
  WorkspaceBoardRef,
  WorkspaceCommitPair,
  WorkspaceIssue,
  WorkspaceIssueDetail,
  WorkspaceIssueFacts,
  WorkspaceMilestone,
  WorkspacePullRequest,
  WorkspacePullRequestDetail,
  WorkspacePullRequestDetailResult,
  WorkspacePullRequestFacts,
  WorkspaceRepository,
  WorkspaceSyncStatus,
  WorkspaceTransition,
} from "@irudd-scope/protocol/github-workspace";

export type {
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
  WorkspaceSyncStatus,
  WorkspaceTransition,
};

export type AppGitHubWorkspacePreviewSyncStatus = {
  readonly state: "preview";
  readonly updatedAt: null;
  readonly lastSuccessAt: null;
  readonly error: null;
};

export type AppGitHubWorkspaceSyncStatus =
  | WorkspaceSyncStatus
  | AppGitHubWorkspacePreviewSyncStatus;

/** Read-only GitHub workspace facts exposed to sandboxed app tabs via `@scope/app`. */
export type AppGitHubWorkspaceSnapshot = {
  readonly generation: number;
  readonly repository: WorkspaceRepository | null;
  readonly boardRef: WorkspaceBoardRef | null;
  readonly viewer: string | null;
  readonly milestones: readonly WorkspaceMilestone[];
  readonly issues: readonly WorkspaceIssueFacts[];
  readonly pullRequests: readonly WorkspacePullRequestFacts[];
  readonly board: WorkspaceBoard | null;
  readonly transitions: readonly WorkspaceTransition[];
  readonly sync: AppGitHubWorkspaceSyncStatus;
  readonly preview?: true;
};

export type AppGitHubWorkspaceConfig = {
  readonly repository?: WorkspaceRepository;
  readonly board?: WorkspaceBoardRef;
};

export type AppGitHubWorkspaceChangedEvent = {
  readonly tabId: string;
  readonly snapshot: AppGitHubWorkspaceSnapshot;
};

type SnapshotSource = {
  readonly generation: number;
  readonly repository: WorkspaceRepository | null;
  readonly boardRef: WorkspaceBoardRef | null;
  readonly viewer: string | null;
  readonly milestones: readonly WorkspaceMilestone[];
  readonly issues: readonly (WorkspaceIssue | WorkspaceIssueFacts)[];
  readonly prs: readonly (WorkspacePullRequest | WorkspacePullRequestFacts)[];
  readonly board: WorkspaceBoard | null;
  readonly transitions: readonly WorkspaceTransition[];
  readonly sync: WorkspaceSyncStatus;
};

function stripIssue(issue: WorkspaceIssue | WorkspaceIssueFacts): WorkspaceIssueFacts {
  if ("local" in issue || "agent" in issue) {
    const { local: _local, agent: _agent, ...facts } = issue as WorkspaceIssue;
    return facts;
  }
  return issue;
}

function stripPr(pr: WorkspacePullRequest | WorkspacePullRequestFacts): WorkspacePullRequestFacts {
  if ("local" in pr || "agent" in pr) {
    const { local: _local, agent: _agent, ...facts } = pr as WorkspacePullRequest;
    return facts;
  }
  return pr;
}

/** Projects a stored workspace snapshot into the read-only facts contract for app tabs. */
export function toAppGitHubWorkspaceSnapshot(source: SnapshotSource): AppGitHubWorkspaceSnapshot {
  return {
    generation: source.generation,
    repository: source.repository,
    boardRef: source.boardRef,
    viewer: source.viewer,
    milestones: source.milestones,
    issues: source.issues.map(stripIssue),
    pullRequests: source.prs.map(stripPr),
    board: source.board,
    transitions: source.transitions,
    sync: source.sync,
  };
}

/**
 * Deterministic preview snapshot used in Canvas previews and offscreen inspection.
 * Never spawns `gh` or reads private desktop repository data.
 */
export function createPreviewGitHubWorkspaceSnapshot(seed?: unknown): AppGitHubWorkspaceSnapshot {
  const base: AppGitHubWorkspaceSnapshot = {
    preview: true,
    generation: 0,
    repository: { owner: "example", name: "preview-repo" },
    boardRef: null,
    viewer: "preview-user",
    milestones: [],
    issues: [],
    pullRequests: [],
    board: null,
    transitions: [],
    sync: {
      state: "preview",
      updatedAt: null,
      lastSuccessAt: null,
      error: null,
    },
  };
  if (!seed || typeof seed !== "object" || Array.isArray(seed)) return base;
  const obj = seed as Record<string, unknown>;
  const repo =
    obj.repository &&
    typeof obj.repository === "object" &&
    !Array.isArray(obj.repository) &&
    typeof (obj.repository as Record<string, unknown>).owner === "string" &&
    typeof (obj.repository as Record<string, unknown>).name === "string"
      ? {
          owner: String((obj.repository as Record<string, unknown>).owner),
          name: String((obj.repository as Record<string, unknown>).name),
        }
      : obj.repository === null
        ? null
        : base.repository;
  return {
    preview: true,
    generation: 0,
    repository: repo,
    boardRef:
      obj.boardRef && typeof obj.boardRef === "object" && !Array.isArray(obj.boardRef)
        ? (obj.boardRef as WorkspaceBoardRef)
        : null,
    viewer: typeof obj.viewer === "string" ? obj.viewer : base.viewer,
    milestones: Array.isArray(obj.milestones) ? (obj.milestones as WorkspaceMilestone[]) : [],
    issues: Array.isArray(obj.issues) ? (obj.issues as WorkspaceIssueFacts[]) : [],
    pullRequests: Array.isArray(obj.pullRequests)
      ? (obj.pullRequests as WorkspacePullRequestFacts[])
      : [],
    board:
      obj.board && typeof obj.board === "object" && !Array.isArray(obj.board)
        ? (obj.board as WorkspaceBoard)
        : null,
    transitions: Array.isArray(obj.transitions) ? (obj.transitions as WorkspaceTransition[]) : [],
    sync: base.sync,
  };
}
