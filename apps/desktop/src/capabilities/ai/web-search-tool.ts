import type { ArtifactStore } from "../../library/store.ts";
import type { SettingsView } from "../../settings.ts";
import type { CapabilityLogStatus } from "../contract.ts";
import type { VfsAuthor } from "../vfs/types.ts";
import { readAppAiCapabilityConfig, resolveModelForRole } from "./config.ts";
import type { OpenRouterAiClient } from "./openrouter.ts";
import { AiSpendTracker, FatalRunError, INTERRUPTED_DETAIL, roundUsd } from "./spend.ts";
import {
  buildCachedWebSearch,
  formatWebSearchDetailReply,
  formatWebSearchPageReply,
  parseWebSearchInput,
  serializeBoundedWebSearchReply,
  type WebSearchCache,
} from "./web-search.ts";

export type WebSearchToolContext = {
  readonly tabId: string;
  readonly runId: string;
  readonly causeId: string;
  readonly actor: VfsAuthor;
  readonly apiKey: string;
  readonly getAbortReason: () => string | null;
  readonly artifacts: ArtifactStore;
  readonly readSettings: () => SettingsView;
  readonly openRouter: OpenRouterAiClient;
  readonly webSearchCache: WebSearchCache;
  readonly spend: AiSpendTracker;
  readonly now: () => number;
  readonly toolTimeoutMs: number;
  readonly getRunSpentUsd: () => number;
  readonly setRunSpentUsd: (nextUsd: number) => void;
  readonly addTokens: (promptTokens: number, completionTokens: number) => void;
};

/**
 * Executes one `web_search` tool call inside an `ai.run` loop, preserving dynamic grant
 * re-checks, zero-cost cached `page`/`detail` lookups, spend-cap reservations, conservative
 * abort/error settlement, and `app_capability_log` auditing.
 */
export async function runWebSearchTool(
  ctx: WebSearchToolContext,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
  const searchStarted = ctx.now();
  const recordSearchLog = (entry: {
    method: "search" | "page" | "detail";
    args: Record<string, unknown>;
    status: CapabilityLogStatus;
    detail?: string | null;
  }) =>
    ctx.artifacts.appCapabilities
      .recordLog({
        tabId: ctx.tabId,
        actor: ctx.actor,
        capability: "web-search",
        method: entry.method,
        args: entry.args,
        durationMs: Math.max(0, ctx.now() - searchStarted),
        status: entry.status,
        detail: entry.detail ?? null,
        causeId: ctx.causeId,
      })
      .catch(() => {});

  if (signal.aborted) {
    throw new Error("Aborted");
  }

  const parsed = parseWebSearchInput(args);
  if (!parsed.ok) {
    await recordSearchLog({
      method: "search",
      args: { invalid: true },
      status: "error",
      detail: parsed.error,
    });
    return { ok: false, text: parsed.error };
  }

  // Dynamically re-check global setting and capability grants before every web_search call.
  const currentSettings = ctx.readSettings();
  if (!currentSettings.appModelsEnabled) {
    const detail = `App AI models turned off (${INTERRUPTED_DETAIL}).`;
    await recordSearchLog({
      method: parsed.value.mode,
      args: { mode: parsed.value.mode },
      status: "denied",
      detail,
    });
    throw new FatalRunError(detail, "disabled", true);
  }
  const currentGrants = (await ctx.artifacts.appCapabilities.readGrants(ctx.tabId)).grants;
  if (signal.aborted) {
    throw new Error("Aborted");
  }
  if (!currentGrants.ai.enabled || !currentGrants["web-search"].enabled) {
    const detail = !currentGrants.ai.enabled
      ? `Capability "ai" was revoked (${INTERRUPTED_DETAIL}).`
      : 'Capability "web-search" is turned off for this app.';
    await recordSearchLog({
      method: parsed.value.mode,
      args: { mode: parsed.value.mode },
      status: "denied",
      detail,
    });
    return { ok: false, text: detail };
  }

  if (parsed.value.mode === "page") {
    const cached = ctx.webSearchCache.get(ctx.tabId, parsed.value.searchId, ctx.now());
    if (!cached) {
      const detail =
        "Cached web search expired or was not found for this app. Run a new web_search with query.";
      await recordSearchLog({
        method: "page",
        args: { mode: "page", cursor: parsed.value.cursor },
        status: "error",
        detail,
      });
      return { ok: false, text: detail };
    }
    const reply = formatWebSearchPageReply(cached, {
      mode: "page",
      offset: parsed.value.offset,
      pageSize: parsed.value.pageSize,
      costUsd: 0,
    });
    const text = serializeBoundedWebSearchReply(reply);
    await recordSearchLog({
      method: "page",
      args: {
        mode: "page",
        query: cached.query,
        searchId: cached.searchId,
        cursor: parsed.value.cursor,
        offset: reply.offset,
        page: reply.page,
        pageSize: reply.pageSize,
        totalResults: reply.totalResults,
        returnedCount: reply.returnedCount,
        hasMore: reply.hasMore,
        truncated: reply.truncated,
        costUsd: 0,
      },
      status: "ok",
    });
    return { ok: true, text };
  }

  if (parsed.value.mode === "detail") {
    const cached = ctx.webSearchCache.get(ctx.tabId, parsed.value.searchId, ctx.now());
    if (!cached) {
      const detail =
        "Cached web search expired or was not found for this app. Run a new web_search with query.";
      await recordSearchLog({
        method: "detail",
        args: {
          mode: "detail",
          searchId: parsed.value.searchId,
          resultId: parsed.value.resultId,
        },
        status: "error",
        detail,
      });
      return { ok: false, text: detail };
    }
    const reply = formatWebSearchDetailReply(cached, parsed.value.resultId);
    if (!reply) {
      const detail = `Result "${parsed.value.resultId}" was not found in cached search "${parsed.value.searchId}".`;
      await recordSearchLog({
        method: "detail",
        args: {
          mode: "detail",
          query: cached.query,
          searchId: cached.searchId,
          resultId: parsed.value.resultId,
        },
        status: "error",
        detail,
      });
      return { ok: false, text: detail };
    }
    const text = serializeBoundedWebSearchReply(reply);
    await recordSearchLog({
      method: "detail",
      args: {
        mode: "detail",
        query: cached.query,
        searchId: cached.searchId,
        resultId: parsed.value.resultId,
        totalResults: reply.totalResults,
        returnedCount: reply.returnedCount,
        hasMore: reply.hasMore,
        truncated: reply.truncated,
        costUsd: 0,
      },
      status: "ok",
    });
    return { ok: true, text };
  }

  // New search: enforce per-run, per-app daily, and global daily spend caps before HTTP.
  const currentAiConfig = readAppAiCapabilityConfig(currentGrants.ai.config);
  const searchModel = resolveModelForRole("fast", currentSettings.appModelRoles, currentAiConfig);
  const capCheck = await ctx.spend.checkCaps({
    tabId: ctx.tabId,
    globalDailyCapUsd: currentSettings.appModelsDailyCapUsd,
    appAiConfig: currentAiConfig,
    runSpentUsd: ctx.getRunSpentUsd(),
  });
  if (!capCheck.ok) {
    await recordSearchLog({
      method: "search",
      args: { mode: "search", query: parsed.value.query, model: searchModel, costUsd: 0 },
      status: "denied",
      detail: capCheck.error,
    });
    throw new FatalRunError(capCheck.error, "spend-cap", true);
  }
  if (signal.aborted) {
    throw new Error("Aborted");
  }

  const reservation = ctx.spend.reserve({
    label: "web-search-spend",
    tabId: ctx.tabId,
    runId: ctx.runId,
    model: searchModel,
    dayUtc: capCheck.dayUtc,
    runCapUsd: capCheck.caps.runCapUsd,
    runSpentUsd: ctx.getRunSpentUsd(),
  });

  const timeoutSignal = AbortSignal.timeout(ctx.toolTimeoutMs);
  const searchSignal = AbortSignal.any([signal, timeoutSignal]);

  try {
    const searchResponse = await ctx.openRouter.runWebSearch({
      apiKey: ctx.apiKey,
      model: searchModel,
      query: parsed.value.query,
      maxResults: parsed.value.maxResults,
      signal: searchSignal,
      onGenerationId: (id) => {
        reservation.generationId = id;
      },
    });
    reservation.generationId = searchResponse.generationId ?? reservation.generationId;
    reservation.promptTokens = searchResponse.promptTokens;
    reservation.completionTokens = searchResponse.completionTokens;
    ctx.addTokens(searchResponse.promptTokens, searchResponse.completionTokens);

    if (searchResponse.costUsd === null) {
      const chargedUsd = await ctx.spend.settleFallback({
        reservation,
        apiKey: ctx.apiKey,
        alreadyLookedUp: Boolean(searchResponse.generationId),
        getRunSpentUsd: ctx.getRunSpentUsd,
        setRunSpentUsd: ctx.setRunSpentUsd,
      });
      const detail =
        "Could not determine OpenRouter cost for web_search; run stopped to protect spend caps.";
      await recordSearchLog({
        method: "search",
        args: {
          mode: "search",
          query: parsed.value.query,
          model: searchModel,
          costUsd: chargedUsd,
        },
        status: "error",
        detail,
      });
      throw new FatalRunError(detail, "cost-unknown", false);
    }

    const billedUsd = roundUsd(searchResponse.costUsd);
    try {
      await ctx.spend.settleExact({
        reservation,
        costUsd: billedUsd,
        generationId: searchResponse.generationId,
        promptTokens: searchResponse.promptTokens,
        completionTokens: searchResponse.completionTokens,
        getRunSpentUsd: ctx.getRunSpentUsd,
        setRunSpentUsd: ctx.setRunSpentUsd,
      });
    } catch (spendFailure) {
      const detail = spendFailure instanceof Error ? spendFailure.message : String(spendFailure);
      await recordSearchLog({
        method: "search",
        args: {
          mode: "search",
          query: parsed.value.query,
          model: searchModel,
          costUsd: billedUsd,
        },
        status: "error",
        detail,
      });
      throw new FatalRunError(detail, "provider-error", false);
    }

    if (signal.aborted) {
      throw new Error("Aborted");
    }
    const postSearchGrants = (await ctx.artifacts.appCapabilities.readGrants(ctx.tabId)).grants;
    if (signal.aborted) {
      throw new Error("Aborted");
    }
    if (!postSearchGrants.ai.enabled || !postSearchGrants["web-search"].enabled) {
      const detail = !postSearchGrants.ai.enabled
        ? `Capability "ai" was revoked (${INTERRUPTED_DETAIL}).`
        : `Capability "web-search" was revoked (${INTERRUPTED_DETAIL}).`;
      await recordSearchLog({
        method: "search",
        args: {
          mode: "search",
          query: parsed.value.query,
          model: searchModel,
          costUsd: billedUsd,
        },
        status: "denied",
        detail,
      });
      throw new FatalRunError(detail, "revoked", true);
    }

    const cached = buildCachedWebSearch({
      query: parsed.value.query,
      summaryText: searchResponse.summaryText,
      citations: searchResponse.citations,
      nowMs: ctx.now(),
    });
    ctx.webSearchCache.put(ctx.tabId, cached, ctx.now());

    const reply = formatWebSearchPageReply(cached, {
      mode: "search",
      offset: 0,
      pageSize: parsed.value.pageSize,
      costUsd: billedUsd,
    });
    const text = serializeBoundedWebSearchReply(reply);

    await recordSearchLog({
      method: "search",
      args: {
        mode: "search",
        query: parsed.value.query,
        searchId: cached.searchId,
        model: searchModel,
        offset: reply.offset,
        page: reply.page,
        pageSize: reply.pageSize,
        totalResults: reply.totalResults,
        returnedCount: reply.returnedCount,
        hasMore: reply.hasMore,
        truncated: reply.truncated,
        costUsd: reply.costUsd,
      },
      status: "ok",
    });

    return { ok: true, text };
  } catch (failure) {
    if (failure instanceof FatalRunError) {
      throw failure;
    }
    const settledCost = await ctx.spend.settleFailure({
      reservation,
      failure,
      apiKey: ctx.apiKey,
      getRunSpentUsd: ctx.getRunSpentUsd,
      setRunSpentUsd: ctx.setRunSpentUsd,
    });
    if (signal.aborted) {
      await recordSearchLog({
        method: "search",
        args: {
          mode: "search",
          query: parsed.value.query,
          model: searchModel,
          costUsd: settledCost,
        },
        status: "error",
        detail: ctx.getAbortReason() ?? `web_search aborted (${INTERRUPTED_DETAIL}).`,
      });
      throw new Error("Aborted");
    }
    const detail = timeoutSignal.aborted
      ? `Tool "web_search" timed out after ${Math.round(ctx.toolTimeoutMs / 1000)} seconds.`
      : failure instanceof Error
        ? failure.message
        : String(failure);
    await recordSearchLog({
      method: "search",
      args: {
        mode: "search",
        query: parsed.value.query,
        model: searchModel,
        costUsd: settledCost,
      },
      status: "error",
      detail,
    });
    return { ok: false, text: detail };
  } finally {
    ctx.spend.release(reservation);
  }
}
