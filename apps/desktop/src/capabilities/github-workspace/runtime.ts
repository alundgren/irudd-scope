import { powerMonitor, type BrowserWindow } from "electron";
import type { ArtifactStore } from "../../library/store.ts";
import { GitHubWorkspaceSync } from "./sync.ts";

/**
 * Starts the single shared GitHub workspace sync scheduler owned by desktop main,
 * wired to power suspend/resume, store mutations, and tab/shutdown cancellation for
 * both standalone `github-workspace` tabs and `app` tabs with the capability enabled.
 */
export function startGitHubWorkspaceSync({
  artifacts,
  window,
}: {
  artifacts: ArtifactStore;
  window: BrowserWindow;
}) {
  const syncing = new GitHubWorkspaceSync(artifacts.githubWorkspaces);

  const unsubscribe = artifacts.subscribe(() => {
    void syncing.reconcile().catch(() => {});
  });
  const suspend = () => syncing.cancelPending();
  const resume = () => {
    void syncing.resume().catch(() => {});
  };
  powerMonitor.on("suspend", suspend);
  powerMonitor.on("resume", resume);
  window.webContents.on("destroyed", suspend);

  artifacts.githubWorkspaces.setHandlers({
    sync: (tabId) => syncing.sync(tabId),
    prDetail: (tabId, nodeId, captured, signal) =>
      syncing.prDetail(tabId, nodeId, captured, signal),
    issueDetail: (tabId, nodeId, signal) => syncing.issueDetail(tabId, nodeId, signal),
  });
  void syncing.start().catch(() => {});

  return {
    sync: syncing,
    cancelPending: () => syncing.cancelPending(),
    resume: () => syncing.resume(),
    cancelTabs: (ids: readonly string[]) => syncing.cancelTabs(ids),
    dispose: () => {
      syncing.cancelPending();
      unsubscribe();
      powerMonitor.removeListener("suspend", suspend);
      powerMonitor.removeListener("resume", resume);
      window.webContents.removeListener("destroyed", suspend);
      artifacts.githubWorkspaces.setHandlers(undefined);
    },
  };
}
