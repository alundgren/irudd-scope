import { writeFile } from "node:fs/promises";
import { dialog, type BrowserWindow } from "electron";
import type { ArtifactStore } from "../../library/store.ts";
import type { Workspace } from "../../workspace/contract.ts";
import { requireAppTab } from "../app-state.ts";
import type {
  AppVfsApplyRequest,
  AppVfsExportRequest,
  AppVfsExportResult,
  AppVfsHistoryRequest,
  AppVfsPersonResult,
  AppVfsReadRequest,
} from "../contract.ts";
import type { CapabilityLogInput } from "../provider.ts";
import { parseVfsBatchOps, summarizeVfsOpsForLog } from "./dispatch.ts";
import { parseVfsRef } from "./helpers.ts";
import { FileError } from "./paths.ts";
import type {
  VfsApplyResult,
  VfsDeletedEntry,
  VfsReadResult,
  VfsRevision,
  VfsSnapshot,
} from "./types.ts";

export type PersonVfsControllerDeps = {
  readonly window: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly workspace: () => Promise<Workspace>;
  readonly recordLog: (entry: CapabilityLogInput) => Promise<void>;
};

function toVfsErrorResult(
  failure: unknown,
  fallback: string,
): { readonly ok: false; readonly error: string; readonly code?: string; readonly path?: string } {
  const error = failure instanceof Error ? failure.message : fallback;
  const code = failure instanceof FileError ? failure.reason : undefined;
  const path = failure instanceof FileError ? failure.path : undefined;
  return {
    ok: false,
    error,
    ...(code ? { code } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

export class PersonVfsController {
  constructor(private readonly deps: PersonVfsControllerDeps) {}

  private async requireVfsGrant(tabId: string): Promise<string | null> {
    await requireAppTab(this.deps.workspace, tabId);
    const enabled = await this.deps.artifacts.appCapabilities.isEnabled(tabId, "vfs");
    return enabled ? null : 'Capability "vfs" is turned off for this app.';
  }

  async snapshot(tabId: string): Promise<AppVfsPersonResult<VfsSnapshot>> {
    const deniedError = await this.requireVfsGrant(tabId);
    if (deniedError) return { ok: false, denied: true, error: deniedError };
    try {
      const result = await this.deps.artifacts.appVfs.snapshot(tabId);
      return { ok: true, result };
    } catch (failure) {
      return toVfsErrorResult(failure, "Could not read app files.");
    }
  }

  async recentDeletes(tabId: string): Promise<AppVfsPersonResult<VfsDeletedEntry[]>> {
    const deniedError = await this.requireVfsGrant(tabId);
    if (deniedError) return { ok: false, denied: true, error: deniedError };
    try {
      const result = await this.deps.artifacts.appVfs.recentDeletes(tabId);
      return { ok: true, result };
    } catch (failure) {
      return toVfsErrorResult(failure, "Could not read recently deleted files.");
    }
  }

  async read(input: AppVfsReadRequest): Promise<AppVfsPersonResult<VfsReadResult>> {
    const deniedError = await this.requireVfsGrant(input.tabId);
    if (deniedError) return { ok: false, denied: true, error: deniedError };
    try {
      const result = await this.deps.artifacts.appVfs.read(
        input.tabId,
        parseVfsRef(input.ref),
        input.limit,
      );
      return { ok: true, result };
    } catch (failure) {
      return toVfsErrorResult(failure, "Could not read file.");
    }
  }

  async history(input: AppVfsHistoryRequest): Promise<AppVfsPersonResult<VfsRevision[]>> {
    const deniedError = await this.requireVfsGrant(input.tabId);
    if (deniedError) return { ok: false, denied: true, error: deniedError };
    try {
      const result = await this.deps.artifacts.appVfs.history(input.tabId, parseVfsRef(input.ref));
      return { ok: true, result };
    } catch (failure) {
      return toVfsErrorResult(failure, "Could not read file history.");
    }
  }

  async apply(input: AppVfsApplyRequest): Promise<AppVfsPersonResult<VfsApplyResult>> {
    const started = Date.now();
    const deniedError = await this.requireVfsGrant(input.tabId);
    if (deniedError) {
      await this.deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method: "apply",
        args: { opCount: input.ops.length },
        durationMs: Date.now() - started,
        status: "denied",
        detail: deniedError,
      });
      return { ok: false, denied: true, error: deniedError };
    }

    let method = "apply";
    let loggedArgs: unknown = { opCount: input.ops.length };
    try {
      const ops = parseVfsBatchOps(input.ops, { allowRestore: true, requireNonEmpty: true });
      const summary = summarizeVfsOpsForLog(ops);
      method = summary.method;
      loggedArgs = summary.args;

      const result = await this.deps.artifacts.appVfs.apply(input.tabId, ops, "person");
      await this.deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method,
        args: loggedArgs,
        durationMs: Date.now() - started,
        status: "ok",
      });
      return { ok: true, result };
    } catch (failure) {
      const errResult = toVfsErrorResult(failure, "VFS operation failed.");
      await this.deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method,
        args: loggedArgs,
        durationMs: Date.now() - started,
        status: "error",
        detail: errResult.code ? `${errResult.code}: ${errResult.error}` : errResult.error,
      });
      return errResult;
    }
  }

  async exportFile(input: AppVfsExportRequest): Promise<AppVfsExportResult> {
    const started = Date.now();
    const deniedError = await this.requireVfsGrant(input.tabId);
    if (deniedError) {
      await this.deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method: "export",
        args: { ref: input.ref },
        durationMs: Date.now() - started,
        status: "denied",
        detail: deniedError,
      });
      return { ok: false, denied: true, error: deniedError };
    }

    try {
      const { entry, bytes } = await this.deps.artifacts.appVfs.read(
        input.tabId,
        parseVfsRef(input.ref),
      );
      const selection = await dialog.showSaveDialog(this.deps.window, {
        title: "Export app file",
        defaultPath: entry.name,
      });
      if (selection.canceled || !selection.filePath) {
        return { ok: true, exported: false };
      }
      await writeFile(selection.filePath, bytes);
      await this.deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method: "export",
        args: { path: entry.path, size: entry.size },
        durationMs: Date.now() - started,
        status: "ok",
      });
      return { ok: true, exported: true };
    } catch (failure) {
      const errResult = toVfsErrorResult(failure, "Could not export file.");
      await this.deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "vfs",
        method: "export",
        args: { ref: input.ref },
        durationMs: Date.now() - started,
        status: "error",
        detail: errResult.code ? `${errResult.code}: ${errResult.error}` : errResult.error,
      });
      return errResult;
    }
  }
}
