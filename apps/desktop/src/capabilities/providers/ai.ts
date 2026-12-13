import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import type { AppWindowTools } from "@irudd-scope/protocol/apps";
import type { DesktopStore } from "../../desktop-store.ts";
import type { ArtifactStore } from "../../library/store.ts";
import type { SettingsView } from "../../settings.ts";
import {
  DEFAULT_APP_MODEL_ROLES,
  DEFAULT_GLOBAL_DAILY_CAP_USD,
  parseAppAiCapabilityConfig,
  readAppAiCapabilityConfig,
} from "../ai/config.ts";
import type { OpenRouterAiClient } from "../ai/openrouter.ts";
import { AppAiRunner, INTERRUPTED_DETAIL } from "../ai/runner.ts";
import type { AppVfsToolCaller } from "../ai/tool-dispatch.ts";
import type { AbortAppAiRunRequest } from "../contract.ts";
import type { LiveDriveExecuteInput, LiveDriveExecuteResult } from "../live-drive.ts";
import { asPlainObject, type CapabilityLogInput, type CapabilityProvider } from "../provider.ts";

const DEFAULT_FALLBACK_SETTINGS: SettingsView = {
  voiceGenerationEnabled: false,
  appModelsEnabled: false,
  appModelRoles: { ...DEFAULT_APP_MODEL_ROLES },
  appModelsDailyCapUsd: DEFAULT_GLOBAL_DAILY_CAP_USD,
  cardChatEnabled: false,
  cardChatProgram: null,
  hasApiKey: false,
  keyStorage: "session",
};

type ReservedAiSlot = Extract<ReturnType<AppAiRunner["reserveSlot"]>, { ok: true }>["slot"];

export type AiProviderDeps = {
  readonly window: BrowserWindow;
  readonly artifacts: ArtifactStore;
  readonly store?: DesktopStore;
  readonly isActiveTab: (tabId: string) => boolean;
  readonly callAppVfsTool: AppVfsToolCaller;
  readonly listWindowWebMcpTools: (tabId: string, windowId: string) => AppWindowTools | undefined;
  readonly executeWebMcpTool: (
    input: Omit<LiveDriveExecuteInput, "availableScreens">,
  ) => Promise<LiveDriveExecuteResult>;
  readonly recordLog: (entry: CapabilityLogInput) => Promise<void>;
  readonly openRouter?: OpenRouterAiClient;
  readonly now: () => number;
  readonly aiToolTimeoutMs?: number;
};

export type AiProviderHandle = {
  readonly provider: CapabilityProvider;
  readonly abortRun: (input: AbortAppAiRunRequest) => boolean;
  readonly clearWebSearchCacheForTab: (tabId: string) => void;
  readonly clearAllWebSearchCache: () => void;
};

export function createAiProvider(deps: AiProviderDeps): AiProviderHandle {
  const aiRunner = new AppAiRunner({
    artifacts: deps.artifacts,
    readSettings: () => deps.store?.settings() ?? DEFAULT_FALLBACK_SETTINGS,
    getApiKey: async () => (deps.store ? deps.store.secret("apiKey") : undefined),
    readDailySpend: async (tabId, dayUtc) =>
      deps.store ? deps.store.readAppAiDailySpend(tabId, dayUtc) : { globalUsd: 0, appUsd: 0 },
    recordSpend: async (entry) => {
      if (deps.store) await deps.store.recordAppAiSpend(entry);
    },
    isActiveTab: deps.isActiveTab,
    callAppVfsTool: deps.callAppVfsTool,
    listWindowWebMcpTools: deps.listWindowWebMcpTools,
    executeWebMcpTool: deps.executeWebMcpTool,
    sendStreamEvent: (payload) => {
      if (!deps.window.isDestroyed()) {
        deps.window.webContents.send("scope:app-ai-event", payload);
      }
    },
    recordLog: (entry) => {
      const steps =
        entry.args && typeof entry.args === "object" && !Array.isArray(entry.args)
          ? (entry.args as { steps?: unknown }).steps
          : 0;
      if (typeof steps === "number" && steps > 0) {
        return deps.artifacts.appCapabilities.recordLog(entry);
      }
      return deps.recordLog(entry);
    },
    ...(deps.openRouter ? { openRouter: deps.openRouter } : {}),
    now: deps.now,
    ...(deps.aiToolTimeoutMs !== undefined ? { toolTimeoutMs: deps.aiToolTimeoutMs } : {}),
  });

  const provider: CapabilityProvider = {
    id: "ai",
    checkGrantInProvider: true,

    parseConfig(raw) {
      return parseAppAiCapabilityConfig(raw) as Record<string, unknown>;
    },

    summarizeConfig(config) {
      const aiCfg = readAppAiCapabilityConfig(asPlainObject(config));
      return {
        ...(aiCfg.runCapUsd !== undefined ? { runCapUsd: aiCfg.runCapUsd } : {}),
        ...(aiCfg.dailyCapUsd !== undefined ? { dailyCapUsd: aiCfg.dailyCapUsd } : {}),
        ...(aiCfg.roleOverrides ? { roleOverrides: aiCfg.roleOverrides } : {}),
      };
    },

    summarizeArgs(_method, args) {
      const obj = asPlainObject(args);
      return {
        ...(typeof obj.role === "string" ? { role: obj.role } : {}),
        ...(typeof obj.runId === "string" ? { runId: obj.runId } : {}),
      };
    },

    reserve(input, frame) {
      const obj = asPlainObject(input.args);
      const rawRunId =
        typeof obj.runId === "string" && obj.runId.length > 0 && obj.runId.length <= 128
          ? obj.runId
          : randomUUID();
      const reservation = aiRunner.reserveSlot(
        input.tabId,
        input.channel,
        frame.windowId,
        rawRunId,
      );
      if (!reservation.ok) {
        return {
          ok: false,
          denied: true,
          code: "busy",
          error: reservation.error,
          log: {
            actor: "app",
            args: { reason: "concurrent-run" },
            detail: reservation.error,
            omitCauseId: true,
          },
        };
      }
      return {
        ok: true,
        context: reservation.slot,
        release: () => {
          aiRunner.releaseSlot(input.tabId, reservation.slot.token);
        },
      };
    },

    async invoke(input, meta) {
      const slot = meta.reservationContext as ReservedAiSlot;
      return aiRunner.execute({
        slot,
        method: input.method,
        rawArgs: input.args,
        tabHidden: Boolean(meta.tab.hidden),
      });
    },

    activeRunForTab(tabId) {
      return aiRunner.activeForTab(tabId) ?? undefined;
    },

    stopForTab(tabId) {
      return aiRunner.abortForTab(tabId, `Stopped by person (${INTERRUPTED_DETAIL}).`, "denied");
    },

    onGrantChanged({ tabId, enabled }) {
      if (!enabled) {
        aiRunner.abortForTab(
          tabId,
          `Capability "ai" was revoked (${INTERRUPTED_DETAIL}).`,
          "denied",
        );
        aiRunner.clearWebSearchCacheForTab(tabId);
      }
    },

    onFrameRemoved(tabId, channel, windowId) {
      aiRunner.abortForFrame(tabId, channel, windowId || undefined);
    },

    onTabHidden(tabId) {
      aiRunner.abortForTab(tabId, `App tab hidden (${INTERRUPTED_DETAIL}).`);
    },

    onTabRemoved(tabId) {
      aiRunner.abortForTab(tabId, `App tab closed or trashed (${INTERRUPTED_DETAIL}).`);
      aiRunner.clearWebSearchCacheForTab(tabId);
    },

    onSettingsChanged(settings) {
      if (!settings.appModelsEnabled) {
        aiRunner.abortAll(`App AI models turned off (${INTERRUPTED_DETAIL}).`, "denied");
      } else if (settings.hasApiKey === false) {
        aiRunner.abortAll(`OpenRouter API key removed (${INTERRUPTED_DETAIL}).`, "error");
      }
    },

    dispose() {
      aiRunner.abortAll(`Scope is shutting down (${INTERRUPTED_DETAIL}).`, "error");
      aiRunner.clearAllWebSearchCache();
    },
  };

  return {
    provider,
    abortRun: (input) => aiRunner.abortRun(input.tabId, input.channel, input.runId),
    clearWebSearchCacheForTab: (tabId) => aiRunner.clearWebSearchCacheForTab(tabId),
    clearAllWebSearchCache: () => aiRunner.clearAllWebSearchCache(),
  };
}
