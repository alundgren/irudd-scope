import type { Schema } from "effect";
import { ScopeError } from "@irudd-scope/protocol";
import type {
  AppsCommand,
  AppsReply,
  AppSummary,
  AppWindowTools,
} from "@irudd-scope/protocol/apps";
import { APP_TAB_TYPE } from "../canvas-records/contract.ts";
import type { ArtifactStore } from "../library/store.ts";
import type { Workspace } from "../workspace/contract.ts";
import { decodeAppTabState, requireAppTab } from "./app-state.ts";
import {
  LiveDriveError,
  type LiveDriveExecuteInput,
  type LiveDriveExecuteResult,
} from "./live-drive.ts";
import type { CapabilityProvider } from "./provider.ts";
import { CAPABILITIES, type CapabilityId } from "./registry.ts";
import type { VfsPausePolicy, VfsToolExecutionResult } from "./vfs/agent-tools.ts";
import type { VfsAuthor } from "./vfs/types.ts";

export type AppsCommandControllerDeps = {
  readonly artifacts: ArtifactStore;
  readonly workspace: () => Promise<Workspace>;
  readonly providers: ReadonlyMap<CapabilityId, CapabilityProvider>;
  readonly mountedWindowsForTab: (tabId: string) => string[];
  readonly listToolsForTab: (tabId: string, mountedWindows: readonly string[]) => AppWindowTools[];
  readonly driveApp: (
    input: Omit<LiveDriveExecuteInput, "availableScreens">,
  ) => Promise<LiveDriveExecuteResult>;
  readonly callAppTool: (input: {
    readonly tabId: string;
    readonly cardId?: string;
    readonly actor: VfsAuthor;
    readonly tool: string;
    readonly input: Record<string, unknown>;
    readonly causeId?: string | null;
    readonly pausePolicy: VfsPausePolicy;
  }) => Promise<VfsToolExecutionResult>;
};

export class AppsCommandController {
  constructor(private readonly deps: AppsCommandControllerDeps) {}

  async listApps(): Promise<AppSummary[]> {
    const ws = await this.deps.workspace();
    const appTabs = ws.tabs.filter((entry) => entry.type === APP_TAB_TYPE);
    const summaries = await Promise.all(
      appTabs.map(async (tab): Promise<AppSummary | null> => {
        const decoded = decodeAppTabState(tab);
        if (!decoded) return null;
        const snapshot = await this.deps.artifacts.appCapabilities.readGrants(tab.id);
        const capabilities: Record<string, boolean> = {};
        for (const def of CAPABILITIES) {
          capabilities[def.id] = snapshot.grants[def.id].enabled;
        }
        const windows = this.deps.mountedWindowsForTab(tab.id);
        return {
          tabId: tab.id,
          title: tab.title,
          mode: decoded.mode,
          hidden: Boolean(tab.hidden),
          mounted: windows.includes("main"),
          capabilities,
          windows,
        };
      }),
    );
    return summaries.filter((entry): entry is AppSummary => entry !== null);
  }

  async listAppTools(tabId: string): Promise<Extract<AppsReply, { type: "tools" }>> {
    const { tab } = await requireAppTab(this.deps.workspace, tabId).catch(() => {
      throw new ScopeError(404, "App tab not found.");
    });
    const snapshot = await this.deps.artifacts.appCapabilities.readGrants(tabId);
    const grants = {} as Record<CapabilityId, boolean>;
    const capabilities: Record<string, boolean> = {};
    for (const def of CAPABILITIES) {
      const enabled = snapshot.grants[def.id].enabled;
      grants[def.id] = enabled;
      capabilities[def.id] = enabled;
    }
    const hostTools: string[] = [];
    for (const def of CAPABILITIES) {
      const provider = this.deps.providers.get(def.id);
      if (provider?.hostToolNames) {
        hostTools.push(...provider.hostToolNames(grants));
      }
    }
    const mountedWindows = this.deps.mountedWindowsForTab(tabId);
    const windows = this.deps.listToolsForTab(tabId, mountedWindows);
    return {
      type: "tools",
      tabId,
      title: tab.title,
      mounted: mountedWindows.includes("main"),
      capabilities,
      hostTools,
      windows,
    };
  }

  async handleCommand(command: AppsCommand, signal?: AbortSignal): Promise<AppsReply> {
    if (command.action === "list") {
      return { type: "list", apps: await this.listApps() };
    }
    if (command.action === "tools") {
      return this.listAppTools(command.tabId);
    }
    if (command.action === "drive") {
      try {
        const result = await this.deps.driveApp({
          tabId: command.tabId,
          actor: "cli",
          action: command.drive,
          ...(command.windowId !== undefined ? { windowId: command.windowId } : {}),
          ...(command.screen !== undefined ? { screen: command.screen } : {}),
          ...(command.steps !== undefined ? { steps: command.steps } : {}),
          ...(command.query !== undefined ? { query: command.query } : {}),
          ...(command.tool !== undefined ? { tool: command.tool } : {}),
          ...(command.args !== undefined ? { args: command.args } : {}),
          ...(signal ? { signal } : {}),
        });
        return {
          type: "drive",
          tabId: result.tabId,
          windowId: result.windowId,
          drive: result.drive,
          tool: result.tool,
          causeId: result.causeId,
          result: result.result,
        };
      } catch (failure) {
        if (failure instanceof ScopeError) throw failure;
        if (failure instanceof LiveDriveError) {
          const status =
            failure.code === "not-found"
              ? 404
              : failure.code === "invalid"
                ? 400
                : failure.code === "timeout"
                  ? 408
                  : 409;
          throw new ScopeError(status, failure.message, failure.code);
        }
        throw new ScopeError(
          500,
          failure instanceof Error ? failure.message : "Live app drive failed.",
        );
      }
    }

    const { cardId } = await requireAppTab(this.deps.workspace, command.tabId).catch(() => {
      throw new ScopeError(404, "App tab not found.");
    });
    const { op, ...rest } = command.vfs;
    const vfsResult = await this.deps.callAppTool({
      tabId: command.tabId,
      cardId,
      actor: "cli",
      tool: op,
      input: rest as Record<string, unknown>,
      pausePolicy: "block-live-writes",
    });
    if (!vfsResult.ok) {
      const status =
        vfsResult.code === "denied" ? 403 : vfsResult.code === "app-paused" ? 409 : 400;
      throw new ScopeError(status, vfsResult.error, vfsResult.code);
    }
    return {
      type: "vfs",
      tabId: command.tabId,
      op,
      result: vfsResult.data as Schema.Json,
    };
  }
}
