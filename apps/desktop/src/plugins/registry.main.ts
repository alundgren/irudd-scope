import { Schema } from "effect";
import { CANVAS_TAB_TYPE } from "../canvas-records/contract.ts";
import { registerPlanIpc } from "./plan/main.ts";
import { registerSketchpadIpc } from "./sketchpad/main.ts";
import { registerPullRequestsIpc } from "./pull-requests/main.ts";
import { registerGitHubWorkspaceIpc } from "./github-workspace/main.ts";
import type { MainPluginContext } from "./main-api.ts";
import { registerFolderIpc } from "./folder/main.ts";
import { registerSessionsIpc } from "./sessions/main.ts";
import { cardImages } from "../card-chat/card-image.ts";
import { registerCardChat } from "../card-chat/view.ts";
import { findCardTools } from "./canvas/cards/registry.ts";
import { CanvasTabState } from "./canvas/contract.ts";
import { registerCanvasIpc } from "./canvas/main.ts";
import { createAppGitHubWorkspaceToolsProvider } from "../capabilities/github-workspace/agent-tools.ts";
import { startGitHubWorkspaceSync } from "../capabilities/github-workspace/runtime.ts";
import { createAppLiveDriveToolsProvider } from "../capabilities/live-drive-tools.ts";
import { createAppVfsToolsProvider } from "../capabilities/vfs/agent-tools.ts";
import { registerAppIpc } from "./app/main.ts";

export function registerMainPlugins(context: MainPluginContext) {
  registerPlanIpc(context);
  registerSketchpadIpc(context);
  const githubWorkspaceRuntime = startGitHubWorkspaceSync({
    artifacts: context.artifacts,
    window: context.window,
  });
  const apps = registerAppIpc(context, { githubWorkspaceSync: githubWorkspaceRuntime.sync });
  const appVfsTools = createAppVfsToolsProvider({
    artifacts: context.artifacts,
    workspace: context.workspace,
    resolveVfsBackend: (tabId, turnId) => apps.resolveAgentVfsBackend(tabId, turnId),
  });
  const appGitHubTools = createAppGitHubWorkspaceToolsProvider({
    artifacts: context.artifacts,
    workspace: context.workspace,
  });
  const appLiveDriveTools = createAppLiveDriveToolsProvider({
    capabilities: apps.capabilities,
    workspace: context.workspace,
  });
  const images = cardImages();
  const cardChat = registerCardChat(context, {
    images,
    findCardTools,
    onTurnChange: (event) => {
      apps.setAgentTurn({
        tabId: event.tabId,
        active: event.active,
        ...(event.turnId ? { causeId: event.turnId } : {}),
        ...(event.harness ? { actor: `agent:${event.harness}` } : {}),
      });
    },
    beforeEdit: (target) => apps.checkCodeEditAllowed(target.tabId),
    extraTools: async (toolContext) => [
      ...(await appLiveDriveTools(toolContext)),
      ...(await appVfsTools(toolContext)),
      ...(await appGitHubTools(toolContext)),
    ],
    openCard: async (tabId) => {
      const ws = await context.workspace();
      const tab = ws.tabs.find((entry) => entry.id === tabId && entry.type === CANVAS_TAB_TYPE);
      if (!tab) return null;
      let openCardId: string | undefined;
      try {
        openCardId = Schema.decodeUnknownSync(CanvasTabState)(tab.state).data.open;
      } catch {
        return null;
      }
      if (!openCardId) return null;
      const row = await context.artifacts.canvases.card(tabId, openCardId);
      if (!row) return null;
      const title = await context.artifacts.canvases.cardTitle(tabId, openCardId);
      return { cardId: openCardId, type: row.type, title };
    },
  });
  const canvas = registerCanvasIpc(context, {
    images,
    cardTools: cardChat.tools,
    ensureExternalTurn: cardChat.ensureExternalTurn,
    resolveExternalTurn: cardChat.resolveExternalTurn,
    recordExternalChanges: cardChat.recordExternalChanges,
    onCommitted: cardChat.sweepLater,
  });
  const sessions = registerSessionsIpc(context);
  const pullRequests = registerPullRequestsIpc(context);
  const githubWorkspaces = registerGitHubWorkspaceIpc(context, githubWorkspaceRuntime.sync);
  const folders = registerFolderIpc(context);
  return {
    appsCommand: apps.appsCommand,
    canvasesCommand: canvas.canvasesCommand,
    chatCommand: cardChat.chatCommand,
    folderCommand: folders.command,
    watchFolder: folders.watch,
    cancelPullRequests: () => {
      pullRequests.cancelPending();
      githubWorkspaceRuntime.cancelPending();
    },
    resumePullRequests: async () => {
      await Promise.all([pullRequests.resume(), githubWorkspaceRuntime.resume()]);
    },
    cancelTabs: (ids: string[]) => {
      pullRequests.cancelTabs(ids);
      githubWorkspaceRuntime.cancelTabs(ids);
      cardChat.removed(ids);
      apps.cancelTabs(ids);
      folders.cancelTabs(ids);
    },
    hiddenTabs: (ids: string[]) => {
      folders.tabsClosed(ids);
      apps.hiddenTabs(ids);
    },
    dispose: () => {
      folders.dispose();
      apps.dispose();
      cardChat.dispose();
      images.close();
      sessions.dispose();
      pullRequests.dispose();
      githubWorkspaces.dispose();
      githubWorkspaceRuntime.dispose();
    },
  };
}
