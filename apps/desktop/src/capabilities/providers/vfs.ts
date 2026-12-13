import type { BrowserWindow } from "electron";
import type { ArtifactStore } from "../../library/store.ts";
import type { Workspace } from "../../workspace/contract.ts";
import { checkAppVfsPauseReason } from "../app-state.ts";
import type { InvokeAppCapabilityRequest, InvokeAppCapabilityResult } from "../contract.ts";
import type { CapabilityInvokeMeta, CapabilityLogInput, CapabilityProvider } from "../provider.ts";
import { VFS_TOOL_NAMES } from "../vfs/agent-tools.ts";
import { bindVfsBackend, dispatchVfsMethod, summarizeVfsArgsForLog } from "../vfs/dispatch.ts";
import { FileError } from "../vfs/paths.ts";

export type VfsProviderDeps = {
  readonly window: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly workspace: () => Promise<Workspace>;
  readonly recordLog: (entry: CapabilityLogInput) => Promise<void>;
};

export function createVfsProvider(deps: VfsProviderDeps): CapabilityProvider {
  const stopVfsWatch = deps.artifacts.appVfs.onAnyChange((tabId, event) => {
    if (deps.window.isDestroyed()) return;
    deps.window.webContents.send("scope:app-vfs-changed", { tabId, event });
  });
  const stopVfsDeletedWatch = deps.artifacts.appVfs.onAnyDeleted((tabId) => {
    if (deps.window.isDestroyed()) return;
    deps.window.webContents.send("scope:app-vfs-deleted-changed", { tabId });
  });

  return {
    id: "vfs",
    actorMode: "app-only",

    summarizeArgs(method, args) {
      return summarizeVfsArgsForLog(method, args);
    },

    hostToolNames(grants) {
      return grants.vfs ? VFS_TOOL_NAMES : [];
    },

    async invoke(
      input: InvokeAppCapabilityRequest,
      meta: CapabilityInvokeMeta,
    ): Promise<InvokeAppCapabilityResult> {
      const loggedArgs = summarizeVfsArgsForLog(input.method, input.args);

      // Never let an app frame read or write live VFS while its code's API version
      // is unsupported or its dataVersion disagrees with host app_data_state.
      const compatError = await checkAppVfsPauseReason(
        deps.workspace,
        deps.artifacts,
        input.tabId,
        meta.cardId,
      );
      if (compatError) {
        await deps.recordLog({
          tabId: input.tabId,
          actor: meta.actor,
          capability: "vfs",
          method: input.method,
          args: loggedArgs,
          durationMs: Date.now() - meta.started,
          status: "denied",
          detail: compatError,
          causeId: meta.causeId,
        });
        return { ok: false, denied: true, error: compatError };
      }

      try {
        const result = await dispatchVfsMethod(
          bindVfsBackend(deps.artifacts.appVfs, input.tabId),
          input.method,
          input.args,
          { author: "app", allowRestore: false },
        );

        await deps.recordLog({
          tabId: input.tabId,
          actor: meta.actor,
          capability: "vfs",
          method: input.method,
          args: loggedArgs,
          durationMs: Date.now() - meta.started,
          status: "ok",
          causeId: meta.causeId,
        });
        return { ok: true, result };
      } catch (failure) {
        const error = failure instanceof Error ? failure.message : "VFS operation failed.";
        const code = failure instanceof FileError ? failure.reason : undefined;
        const path = failure instanceof FileError ? failure.path : undefined;
        await deps.recordLog({
          tabId: input.tabId,
          actor: meta.actor,
          capability: "vfs",
          method: input.method,
          args: loggedArgs,
          durationMs: Date.now() - meta.started,
          status: "error",
          detail: code ? `${code}: ${error}` : error,
          causeId: meta.causeId,
        });
        return {
          ok: false,
          error,
          ...(code ? { code } : {}),
          ...(path !== undefined ? { path } : {}),
        };
      }
    },

    dispose() {
      stopVfsDeletedWatch();
      stopVfsWatch();
    },
  };
}
