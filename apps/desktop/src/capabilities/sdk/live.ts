import { ensureFrameWebMcpRegistry } from "../webmcp.ts";
import { createLiveAi } from "./ai.ts";
import { createLiveExternalLinks } from "./external-links.ts";
import { createLiveGitHubWorkspace } from "./github-workspace.ts";
import { createLiveRpc } from "./rpc.ts";
import { createLiveVfs } from "./vfs.ts";
import { createLiveWindows } from "./windows.ts";

export function createLiveAppSdk() {
  ensureFrameWebMcpRegistry();
  const rpc = createLiveRpc();
  const { openExternal } = createLiveExternalLinks(rpc);
  const windows = createLiveWindows(rpc);
  const vfs = createLiveVfs(rpc);
  const githubWorkspace = createLiveGitHubWorkspace(rpc);
  const ai = createLiveAi(rpc);

  return {
    isPreview: false as const,
    capabilities: rpc.capabilities,
    openExternal,
    windows,
    vfs,
    githubWorkspace,
    ai,
  };
}
