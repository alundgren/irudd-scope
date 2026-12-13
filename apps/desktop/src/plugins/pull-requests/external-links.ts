import { shell } from "electron";
import { decode } from "@irudd-scope/protocol";
import {
  createFrameNavigationWatcher,
  findSrcdocFrame,
  validateExternalUrl,
} from "../../capabilities/external-links.ts";
import type { MainPluginContext } from "../main-api.ts";
import { PullRequestsExternalLink, PullRequestsFrame, pullRequestsArtifactId } from "./contract.ts";

export function registerPullRequestsExternalLinks({
  window,
  handle,
  workspace,
  artifacts,
}: MainPluginContext) {
  const frames = new Map<number, PullRequestsFrame>();

  async function owner(input: PullRequestsFrame | PullRequestsExternalLink) {
    const tab = (await workspace()).tabs.find((entry) => entry.id === input.tabId);
    if (!tab || tab.type !== "pull-requests") throw new Error("This PR inbox is no longer open.");
    const artifact = await artifacts.get(pullRequestsArtifactId(tab.state));
    if (artifact.kind !== "pull-requests" || artifact.name !== input.name)
      throw new Error("This link belongs to another PR inbox.");
  }

  async function open(value: unknown) {
    const input = decode(PullRequestsExternalLink, value);
    const url = validateExternalUrl(
      input.url,
      "PR inbox links must use HTTP or HTTPS without embedded credentials.",
    );
    await owner(input);
    await shell.openExternal(url.href);
  }

  handle("scope:open-pull-requests-link", open);
  handle("scope:register-pull-requests-frame", async (value) => {
    const input = decode(PullRequestsFrame, value);
    await owner(input);
    const target = findSrcdocFrame(window, `scope-pull-requests-${input.tabId}-${input.channel}`);
    if (!target) throw new Error("The PR inbox document is not ready. Retry the link.");
    for (const [id, frame] of frames)
      if (frame.tabId === input.tabId && frame.channel === input.channel) frames.delete(id);
    frames.set(target.frameTreeNodeId, input);
  });
  handle("scope:unregister-pull-requests-frame", (value) => {
    const input = decode(PullRequestsFrame, value);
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
          window.webContents.send("scope:pull-requests-link-result", {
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
