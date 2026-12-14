import type {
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
} from "../github-workspace/types.ts";
import { deepFreeze, type AppSdkRpc } from "./rpc.ts";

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
};

export type AppGitHubWorkspaceClient = Readonly<{
  snapshot(): Promise<AppGitHubWorkspaceSnapshot>;
  watch(listener: (snapshot: AppGitHubWorkspaceSnapshot) => void): () => void;
  sync(): Promise<AppGitHubWorkspaceSnapshot>;
  prDetail(nodeId: string, captured?: WorkspaceCommitPair): Promise<WorkspacePullRequestDetail>;
  loadPrDetails(nodeIds: readonly string[]): Promise<WorkspacePullRequestDetailResult[]>;
  issueDetail(nodeId: string): Promise<WorkspaceIssueDetail>;
}>;

export function createLiveGitHubWorkspace(rpc: AppSdkRpc): AppGitHubWorkspaceClient {
  const watchers = new Set<(snapshot: AppGitHubWorkspaceSnapshot) => void>();
  let latestSnapshot: AppGitHubWorkspaceSnapshot | null = null;
  let latestGeneration = -1;

  function deliverSnapshot(raw: AppGitHubWorkspaceSnapshot): AppGitHubWorkspaceSnapshot {
    const frozen = deepFreeze(raw);
    if (frozen.generation < latestGeneration) {
      return latestSnapshot ?? frozen;
    }
    const changed = latestSnapshot === null || frozen.generation !== latestGeneration;
    latestGeneration = frozen.generation;
    latestSnapshot = frozen;
    if (changed) {
      for (const watcher of watchers) {
        try {
          watcher(frozen);
        } catch (error) {
          console.error(error);
        }
      }
    }
    return frozen;
  }

  const client: AppGitHubWorkspaceClient = Object.freeze({
    async snapshot(): Promise<AppGitHubWorkspaceSnapshot> {
      const res = await rpc.callCapability<AppGitHubWorkspaceSnapshot>(
        "github-workspace",
        "snapshot",
        {},
      );
      return deliverSnapshot(res);
    },
    watch(listener: (snapshot: AppGitHubWorkspaceSnapshot) => void): () => void {
      watchers.add(listener);
      if (latestSnapshot) {
        try {
          listener(latestSnapshot);
        } catch (error) {
          console.error(error);
        }
      } else if (rpc.capabilities.has("github-workspace")) {
        void client.snapshot().catch(() => {});
      }
      return () => {
        watchers.delete(listener);
      };
    },
    async sync(): Promise<AppGitHubWorkspaceSnapshot> {
      const res = await rpc.callCapability<AppGitHubWorkspaceSnapshot>(
        "github-workspace",
        "sync",
        {},
      );
      return deliverSnapshot(res);
    },
    async prDetail(
      nodeId: string,
      captured?: WorkspaceCommitPair,
    ): Promise<WorkspacePullRequestDetail> {
      return rpc.callCapability<WorkspacePullRequestDetail>("github-workspace", "prDetail", {
        nodeId,
        ...(captured !== undefined ? { captured } : {}),
      });
    },
    async loadPrDetails(nodeIds: readonly string[]): Promise<WorkspacePullRequestDetailResult[]> {
      return rpc.callCapability<WorkspacePullRequestDetailResult[]>(
        "github-workspace",
        "loadPrDetails",
        { nodeIds },
      );
    },
    async issueDetail(nodeId: string): Promise<WorkspaceIssueDetail> {
      return rpc.callCapability<WorkspaceIssueDetail>("github-workspace", "issueDetail", {
        nodeId,
      });
    },
  });

  rpc.onGitHubSnapshot((snapshot) => {
    deliverSnapshot(snapshot);
  });

  rpc.onGrantsChange((prev, next) => {
    const prevEnabled = Boolean(prev["github-workspace"]);
    const nextEnabled = Boolean(next["github-workspace"]);
    if (!nextEnabled) {
      latestSnapshot = null;
      latestGeneration = -1;
    } else if (!prevEnabled && watchers.size > 0) {
      void client.snapshot().catch(() => {});
    }
  });

  return client;
}
