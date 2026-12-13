import type { CapabilityLogInput, CapabilityProvider } from "../provider.ts";

export type WebSearchProviderDeps = {
  readonly recordLog: (entry: CapabilityLogInput) => Promise<void>;
  readonly clearWebSearchCacheForTab: (tabId: string) => void;
  readonly clearAllWebSearchCache: () => void;
};

export function createWebSearchProvider(deps: WebSearchProviderDeps): CapabilityProvider {
  return {
    id: "web-search",

    summarizeArgs() {
      return {};
    },

    hostToolNames(grants) {
      return grants.ai && grants["web-search"] ? ["web_search"] : [];
    },

    onGrantChanged({ tabId, enabled }) {
      if (!enabled) {
        deps.clearWebSearchCacheForTab(tabId);
      }
    },

    async invoke(input, meta) {
      const error =
        'Capability "web-search" is only available via the web_search tool inside ai.run.';
      await deps.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "web-search",
        method: input.method,
        args: {},
        durationMs: Date.now() - meta.started,
        status: "error",
        detail: error,
        causeId: meta.causeId,
      });
      return { ok: false, error };
    },

    onTabRemoved(tabId) {
      deps.clearWebSearchCacheForTab(tabId);
    },

    dispose() {
      deps.clearAllWebSearchCache();
    },
  };
}
