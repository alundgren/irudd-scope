import type { BrowserWindow } from "electron";
import { Schema } from "effect";
import { decode } from "@irudd-scope/protocol";
import {
  MAX_WORKSPACE_DETAIL_IDS,
  WorkspaceCommitPair,
  WorkspaceNodeId,
} from "@irudd-scope/protocol/github-workspace";
import type { ArtifactStore } from "../../library/store.ts";
import { sendAppEvent } from "../app-events.ts";
import type { InvokeAppCapabilityRequest, InvokeAppCapabilityResult } from "../contract.ts";
import { createBurstRateLimiter } from "../external-links.ts";
import {
  parseAppGitHubWorkspaceConfig,
  readAppGitHubWorkspaceConfig,
} from "../github-workspace/config.ts";
import type { GitHubWorkspaceSync } from "../github-workspace/sync.ts";
import { toAppGitHubWorkspaceSnapshot } from "../github-workspace/types.ts";
import {
  asPlainObject,
  type CapabilityInvokeMeta,
  type CapabilityLogInput,
  type CapabilityProvider,
} from "../provider.ts";

export const GITHUB_SYNC_COOLDOWN_MS = 30_000;

const GITHUB_HOST_TOOLS = ["github_snapshot", "github_pr_detail", "github_issue_detail"] as const;

export type GitHubWorkspaceProviderDeps = {
  readonly window: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly githubWorkspaceSync?: GitHubWorkspaceSync;
  readonly hasRegisteredTabFrame: (tabId: string) => boolean;
  readonly recordLog: (entry: CapabilityLogInput) => Promise<void>;
  readonly now: () => number;
  readonly syncCooldownMs?: number;
};

function summarizeGitHubWorkspaceArgsForLog(
  method: string,
  args: unknown,
): Record<string, unknown> {
  const obj = asPlainObject(args);
  if (method === "prDetail") {
    const captured =
      obj.captured && typeof obj.captured === "object" && !Array.isArray(obj.captured)
        ? (obj.captured as Record<string, unknown>)
        : null;
    return {
      nodeId: typeof obj.nodeId === "string" ? obj.nodeId : undefined,
      ...(typeof captured?.headOid === "string" ? { headOid: captured.headOid.slice(0, 12) } : {}),
    };
  }
  if (method === "loadPrDetails") {
    const nodeIds = Array.isArray(obj.nodeIds)
      ? obj.nodeIds.filter((entry): entry is string => typeof entry === "string")
      : [];
    return { count: nodeIds.length, nodeIds: nodeIds.slice(0, 10) };
  }
  if (method === "issueDetail") {
    return { nodeId: typeof obj.nodeId === "string" ? obj.nodeId : undefined };
  }
  return {};
}

export function createGitHubWorkspaceProvider(
  deps: GitHubWorkspaceProviderDeps,
): CapabilityProvider {
  const cooldownMs = deps.syncCooldownMs ?? GITHUB_SYNC_COOLDOWN_MS;
  const syncLimiter = createBurstRateLimiter({
    maxBurst: 1,
    windowMs: cooldownMs,
  });

  const stopGitHubWorkspaceWatch = deps.artifacts.githubWorkspaces.onTabChange(
    (tabId, tabSnapshot) => {
      if (deps.window.isDestroyed()) return;
      if (!deps.hasRegisteredTabFrame(tabId)) return;
      void deps.artifacts.appCapabilities
        .isEnabled(tabId, "github-workspace")
        .then((enabled) => {
          if (!enabled || deps.window.isDestroyed() || !deps.hasRegisteredTabFrame(tabId)) {
            return;
          }
          sendAppEvent(deps.window, {
            type: "github-workspace-changed",
            tabId,
            snapshot: toAppGitHubWorkspaceSnapshot(tabSnapshot),
          });
        })
        .catch(() => {});
    },
  );

  return {
    id: "github-workspace",
    actorMode: "app-only",

    parseConfig(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("GitHub workspace configuration must be an object.");
      }
      return parseAppGitHubWorkspaceConfig(raw as Record<string, unknown>) as Record<
        string,
        unknown
      >;
    },

    summarizeConfig(config) {
      const ghConfig = readAppGitHubWorkspaceConfig(asPlainObject(config));
      return {
        repository: ghConfig.repository
          ? `${ghConfig.repository.owner}/${ghConfig.repository.name}`
          : null,
        ...(ghConfig.board
          ? {
              board: `${ghConfig.board.ownerType}:${ghConfig.board.owner}#${ghConfig.board.number}`,
            }
          : {}),
      };
    },

    summarizeArgs(method, args) {
      return summarizeGitHubWorkspaceArgsForLog(method, args);
    },

    hostToolNames(grants) {
      return grants["github-workspace"] ? GITHUB_HOST_TOOLS : [];
    },

    async onGrantChanged({ tabId, enabled, config }) {
      syncLimiter.clear(tabId);
      if (enabled) {
        const ghConfig = readAppGitHubWorkspaceConfig(asPlainObject(config));
        await deps.artifacts.githubWorkspaces.configureTab(tabId, {
          repository: ghConfig.repository ?? null,
          board: ghConfig.board ?? null,
        });
        await deps.githubWorkspaceSync?.reconcile().catch(() => {});
        if (ghConfig.repository && deps.hasRegisteredTabFrame(tabId)) {
          void deps.githubWorkspaceSync
            ?.interest({ tabId, active: true, refresh: true })
            .catch(() => {});
        }
      } else {
        deps.githubWorkspaceSync?.cancelTabs([tabId]);
      }
    },

    async invoke(
      input: InvokeAppCapabilityRequest,
      meta: CapabilityInvokeMeta,
    ): Promise<InvokeAppCapabilityResult> {
      const store = deps.artifacts.githubWorkspaces;
      const args = asPlainObject(input.args);
      const loggedArgs = summarizeGitHubWorkspaceArgsForLog(input.method, args);

      try {
        let result: unknown;
        let detail: string | undefined;
        switch (input.method) {
          case "snapshot": {
            const snapshot = await store.snapshotByTab(input.tabId);
            result = toAppGitHubWorkspaceSnapshot(snapshot);
            break;
          }
          case "sync": {
            if (!syncLimiter.allow(input.tabId, deps.now())) {
              const snapshot = await store.snapshotByTab(input.tabId);
              result = toAppGitHubWorkspaceSnapshot(snapshot);
              detail = `Skipped sync during ${Math.ceil(cooldownMs / 1000)}s cooldown; returned cached snapshot.`;
              break;
            }
            const snapshot = await store.syncTab(input.tabId);
            result = toAppGitHubWorkspaceSnapshot(snapshot);
            break;
          }
          case "prDetail": {
            const nodeId = decode(WorkspaceNodeId, args.nodeId);
            const captured =
              args.captured === undefined ? undefined : decode(WorkspaceCommitPair, args.captured);
            result = await store.prDetailByTab(input.tabId, nodeId, captured);
            break;
          }
          case "loadPrDetails": {
            const nodeIds = decode(
              Schema.Array(WorkspaceNodeId).check(
                Schema.isMinLength(1),
                Schema.isMaxLength(MAX_WORKSPACE_DETAIL_IDS),
                Schema.makeFilter((ids) => new Set(ids).size === ids.length),
              ),
              args.nodeIds,
            );
            result = await store.prDetailsByTab(input.tabId, nodeIds);
            break;
          }
          case "issueDetail": {
            const nodeId = decode(WorkspaceNodeId, args.nodeId);
            result = await store.issueDetailByTab(input.tabId, nodeId);
            break;
          }
          default: {
            const error = `Unknown github-workspace method: ${input.method}`;
            await deps.recordLog({
              tabId: input.tabId,
              actor: meta.actor,
              capability: "github-workspace",
              method: input.method,
              args: loggedArgs,
              durationMs: Date.now() - meta.started,
              status: "error",
              detail: error,
              causeId: meta.causeId,
            });
            return { ok: false, error };
          }
        }

        await deps.recordLog({
          tabId: input.tabId,
          actor: meta.actor,
          capability: "github-workspace",
          method: input.method,
          args: loggedArgs,
          durationMs: Date.now() - meta.started,
          status: "ok",
          ...(detail ? { detail } : {}),
          causeId: meta.causeId,
        });
        return { ok: true, result };
      } catch (failure) {
        const error =
          failure instanceof Error ? failure.message : "GitHub workspace operation failed.";
        await deps.recordLog({
          tabId: input.tabId,
          actor: meta.actor,
          capability: "github-workspace",
          method: input.method,
          args: loggedArgs,
          durationMs: Date.now() - meta.started,
          status: "error",
          detail: error,
          causeId: meta.causeId,
        });
        return { ok: false, error };
      }
    },

    onTabRemoved(tabId) {
      syncLimiter.clear(tabId);
      deps.githubWorkspaceSync?.cancelTabs([tabId]);
    },

    dispose() {
      stopGitHubWorkspaceWatch();
      syncLimiter.clearAll();
    },
  };
}
