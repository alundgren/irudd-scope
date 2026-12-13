import { shell } from "electron";
import { decode } from "@irudd-scope/protocol";
import {
  createFrameNavigationWatcher,
  findSrcdocFrame,
  validateExternalUrl,
} from "../../capabilities/external-links.ts";
import type { MainPluginContext } from "../main-api.ts";
import { WorkspaceExternalLink, WorkspaceFrame, githubWorkspaceArtifactId } from "./contract.ts";

export function registerGitHubWorkspaceExternalLinks({
  window,
  handle,
  workspace,
  artifacts,
}: MainPluginContext) {
  const frames = new Map<number, WorkspaceFrame>();

  async function owner(input: WorkspaceFrame | WorkspaceExternalLink) {
    const tab = (await workspace()).tabs.find((entry) => entry.id === input.tabId);
    if (!tab || tab.type !== "github-workspace")
      throw new Error("This GitHub workspace tab is no longer open.");
    const artifact = await artifacts.get(githubWorkspaceArtifactId(tab.state));
    if (artifact.kind !== "github-workspace" || artifact.name !== input.name)
      throw new Error("This link belongs to another GitHub workspace tab.");
  }

  async function open(value: unknown) {
    const input = decode(WorkspaceExternalLink, value);
    const url = validateExternalUrl(
      input.url,
      "GitHub workspace links must use HTTP or HTTPS without embedded credentials.",
    );
    await owner(input);
    await shell.openExternal(url.href);
  }

  handle("scope:open-github-workspace-link", open);
  handle("scope:register-github-workspace-frame", async (value) => {
    const input = decode(WorkspaceFrame, value);
    await owner(input);
    const target = findSrcdocFrame(
      window,
      `scope-github-workspace-${input.tabId}-${input.channel}`,
    );
    if (!target) throw new Error("The GitHub workspace document is not ready. Retry the link.");
    for (const [id, frame] of frames)
      if (frame.tabId === input.tabId && frame.channel === input.channel) frames.delete(id);
    frames.set(target.frameTreeNodeId, input);
  });
  handle("scope:unregister-github-workspace-frame", (value) => {
    const input = decode(WorkspaceFrame, value);
    for (const [id, frame] of frames)
      if (frame.tabId === input.tabId && frame.channel === input.channel) frames.delete(id);
  });

  const watcher = createFrameNavigationWatcher(window, frames, {
    mode: "redirect-http",
    onHttpNavigation: (registered, url) => {
      void (async () => {
        let error: string | undefined;
        try {
          await open({ name: registered.name, tabId: registered.tabId, url: url.href });
        } catch (failure) {
          error = failure instanceof Error ? failure.message : "Could not open the browser.";
        }
        if (!window.isDestroyed())
          window.webContents.send("scope:github-workspace-link-result", {
            ...registered,
            url: url.href,
            error,
          });
      })();
    },
  });

  return {
    dispose() {
      watcher.dispose();
      frames.clear();
    },
  };
}
