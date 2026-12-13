import { registerPromptsIpc, initializePromptsTab } from "./prompts/main.ts";
import type { DesktopLifecycle } from "../lifecycle.ts";
import { registerMemoryIpc } from "./memory/main.ts";
import { registerRetroIpc } from "./retro/main.ts";
import { registerPlanIpc } from "./plan/main.ts";
import { registerSketchpadIpc } from "./sketchpad/main.ts";
import { registerPullRequestsIpc } from "./pull-requests/main.ts";
import { registerGitHubWorkspaceIpc } from "./github-workspace/main.ts";
import type { MainPluginContext } from "./main-api.ts";
import { registerFolderIpc } from "./folder/main.ts";
import { registerHarnessesIpc } from "./harnesses/main.ts";
import { registerSessionsIpc } from "./sessions/main.ts";
import { registerCanvasIpc } from "./canvas/main.ts";
import { createAppVfsToolsProvider } from "../capabilities/vfs/agent-tools.ts";
import { registerAppIpc } from "./app/main.ts";

export function registerMainPlugins(context: MainPluginContext) {
  registerPromptsIpc(context);
  registerMemoryIpc(context);
  registerPlanIpc(context);
  const retros = registerRetroIpc(context);
  registerSketchpadIpc(context);
  const apps = registerAppIpc(context);
  const canvases = registerCanvasIpc(context, {
    onTurnChange: (event) => {
      apps.setAgentTurn({
        tabId: event.tabId,
        active: event.active,
        ...(event.turnId ? { causeId: event.turnId } : {}),
        ...(event.harness ? { actor: `agent:${event.harness}` } : {}),
      });
    },
    extraTools: createAppVfsToolsProvider({
      artifacts: context.artifacts,
      workspace: context.workspace,
    }),
  });
  registerHarnessesIpc(context);
  const sessions = registerSessionsIpc(context);
  const pullRequests = registerPullRequestsIpc(context);
  const githubWorkspaces = registerGitHubWorkspaceIpc(context);
  const folders = registerFolderIpc(context);
  return {
    folderCommand: folders.command,
    watchFolder: folders.watch,
    cancelPullRequests: () => {
      pullRequests.cancelPending();
      githubWorkspaces.cancelPending();
    },
    resumePullRequests: async () => {
      await Promise.all([pullRequests.resume(), githubWorkspaces.resume()]);
    },
    cancelTabs: (ids: string[]) => {
      pullRequests.cancelTabs(ids);
      githubWorkspaces.cancelTabs(ids);
      canvases.removed(ids);
      apps.cancelTabs(ids);
      folders.cancelTabs(ids);
    },
    hiddenTabs: (ids: string[]) => folders.tabsClosed(ids),
    dispose: () => {
      folders.dispose();
      apps.dispose();
      canvases.dispose();
      retros.dispose();
      sessions.dispose();
      pullRequests.dispose();
      githubWorkspaces.dispose();
    },
  };
}

export async function initializeBuiltinPlugins(lifecycle: DesktopLifecycle) {
  await initializePromptsTab(lifecycle);
}
