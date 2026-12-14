import { randomUUID } from "node:crypto";
import { shell } from "electron";
import { sanitizeUrlForLog } from "../../library/app-capability-store.ts";
import type { ArtifactStore } from "../../library/store.ts";
import type {
  ConfirmAppCapabilityRequest,
  ExternalLinkConfirmationReason,
  ExternalLinkPolicy,
  InvokeAppCapabilityRequest,
  InvokeAppCapabilityResult,
  PendingLinkConfirmation,
} from "../contract.ts";
import {
  createBurstRateLimiter,
  evaluateExternalLinkPolicy,
  parseExternalLinksConfig,
  readExternalLinksConfig,
  validateExternalUrl,
} from "../external-links.ts";
import {
  asPlainObject,
  type CapabilityInvokeMeta,
  type CapabilityLogInput,
  type CapabilityProvider,
} from "../provider.ts";

const EXTERNAL_LINK_BURST_MAX = 5;
const EXTERNAL_LINK_BURST_WINDOW_MS = 10_000;
const CONFIRMATION_TTL_MS = 300_000;

type StoredConfirmation = PendingLinkConfirmation & {
  readonly tabId: string;
  readonly channel: string;
  readonly createdAt: number;
};

export type ExternalLinksProviderDeps = {
  readonly artifacts: ArtifactStore;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly recordLog: (entry: CapabilityLogInput) => Promise<void>;
};

export type ExternalLinksProviderHandle = {
  readonly provider: CapabilityProvider;
  readonly confirm: (input: ConfirmAppCapabilityRequest) => Promise<InvokeAppCapabilityResult>;
};

function summarizeExternalLinkArgs(args: unknown): Record<string, unknown> {
  const obj = asPlainObject(args);
  if (typeof obj.url === "string") {
    return { url: sanitizeUrlForLog(obj.url) };
  }
  return {};
}

export function createExternalLinksProvider(
  deps: ExternalLinksProviderDeps,
): ExternalLinksProviderHandle {
  const openUrl = deps.openExternal ?? ((url) => shell.openExternal(url));
  const confirmations = new Map<string, StoredConfirmation>();
  const linkLimiter = createBurstRateLimiter({
    maxBurst: EXTERNAL_LINK_BURST_MAX,
    windowMs: EXTERNAL_LINK_BURST_WINDOW_MS,
  });

  function pruneExpiredConfirmations(): void {
    const cutoff = Date.now() - CONFIRMATION_TTL_MS;
    for (const [token, entry] of confirmations) {
      if (entry.createdAt < cutoff) confirmations.delete(token);
    }
  }

  function createConfirmation(input: {
    readonly tabId: string;
    readonly channel: string;
    readonly url: string;
    readonly causeId: string | null;
    readonly reason: ExternalLinkConfirmationReason;
    readonly policy: ExternalLinkPolicy;
    readonly outsideAllowlist: boolean;
    readonly host: string;
  }): PendingLinkConfirmation {
    pruneExpiredConfirmations();
    const token = randomUUID();
    const confirmation: PendingLinkConfirmation = {
      token,
      url: input.url,
      causeId: input.causeId,
      reason: input.reason,
      policy: input.policy,
      outsideAllowlist: input.outsideAllowlist,
      host: input.host,
    };
    confirmations.set(token, {
      ...confirmation,
      tabId: input.tabId,
      channel: input.channel,
      createdAt: Date.now(),
    });
    return confirmation;
  }

  async function logError(
    input: InvokeAppCapabilityRequest,
    meta: CapabilityInvokeMeta,
    detail: string,
    loggedArgs: unknown,
  ): Promise<void> {
    await deps.recordLog({
      tabId: input.tabId,
      actor: meta.actor,
      capability: "external-links",
      method: input.method,
      args: loggedArgs,
      durationMs: Date.now() - meta.started,
      status: "error",
      detail,
      causeId: meta.causeId,
    });
  }

  async function confirm(input: ConfirmAppCapabilityRequest): Promise<InvokeAppCapabilityResult> {
    const started = Date.now();
    pruneExpiredConfirmations();
    const pending = confirmations.get(input.token);
    if (!pending || pending.tabId !== input.tabId) {
      return { ok: false, error: "This link confirmation has expired." };
    }
    confirmations.delete(input.token);

    const safeLoggedUrl = sanitizeUrlForLog(pending.url);
    if (!input.allow) {
      const error = "Opening external link was denied.";
      await deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - started,
        status: "denied",
        detail: "Denied by person.",
        causeId: pending.causeId,
      });
      return { ok: false, denied: true, error };
    }

    const enabled = await deps.artifacts.appCapabilities.isEnabled(input.tabId, "external-links");
    if (!enabled) {
      const error = 'Capability "external-links" is turned off for this app.';
      await deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - started,
        status: "denied",
        detail: error,
        causeId: pending.causeId,
      });
      return { ok: false, denied: true, error };
    }

    try {
      await openUrl(pending.url);
      await deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - started,
        status: "ok",
        detail: "Confirmed by person.",
        causeId: pending.causeId,
      });
      return { ok: true, result: { url: pending.url } };
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "Could not open external link.";
      await deps.recordLog({
        tabId: input.tabId,
        actor: "person",
        capability: "external-links",
        method: "open",
        args: { url: safeLoggedUrl },
        durationMs: Date.now() - started,
        status: "error",
        detail: error,
        causeId: pending.causeId,
      });
      return { ok: false, error };
    }
  }

  const provider: CapabilityProvider = {
    id: "external-links",

    parseConfig(raw) {
      return parseExternalLinksConfig(raw) as Record<string, unknown>;
    },

    summarizeConfig(config) {
      const linkCfg = readExternalLinksConfig(asPlainObject(config));
      return {
        policy: linkCfg.policy,
        allowedDomainCount: linkCfg.allowedDomains.length,
        ...(linkCfg.allowedDomains.length > 0
          ? { allowedDomains: linkCfg.allowedDomains.slice(0, 10) }
          : {}),
      };
    },

    summarizeArgs(_method, args) {
      return summarizeExternalLinkArgs(args);
    },

    async invoke(
      input: InvokeAppCapabilityRequest,
      meta: CapabilityInvokeMeta,
    ): Promise<InvokeAppCapabilityResult> {
      const loggedArgs = summarizeExternalLinkArgs(input.args);
      if (input.method !== "open") {
        const error = `Unknown external-links method: ${input.method}`;
        await logError(input, meta, error, loggedArgs);
        return { ok: false, error };
      }

      const rawUrl =
        input.args && typeof input.args === "object" && "url" in input.args
          ? (input.args as { url: unknown }).url
          : input.args;
      let parsed: URL;
      try {
        parsed = validateExternalUrl(typeof rawUrl === "string" ? rawUrl : "");
      } catch (failure) {
        const error = failure instanceof Error ? failure.message : "Invalid external URL.";
        await logError(input, meta, error, loggedArgs);
        return { ok: false, error };
      }

      const safeLoggedUrl = sanitizeUrlForLog(parsed.href);
      if (!linkLimiter.allow(input.tabId)) {
        const error = "Too many external links opened at once. Try again in a moment.";
        await deps.recordLog({
          tabId: input.tabId,
          actor: meta.actor,
          capability: "external-links",
          method: "open",
          args: { url: safeLoggedUrl },
          durationMs: Date.now() - meta.started,
          status: "denied",
          detail: "External link rate limit exceeded.",
          causeId: meta.causeId,
        });
        return { ok: false, denied: true, error };
      }

      const grantsSnapshot = await deps.artifacts.appCapabilities.readGrants(input.tabId);
      const linkConfig = readExternalLinksConfig(grantsSnapshot.grants["external-links"].config);
      const policyDecision = evaluateExternalLinkPolicy({
        hostname: parsed.hostname,
        config: linkConfig,
        activeRun: meta.agentTurn || meta.causeId !== null,
      });

      if (policyDecision.requiresConfirmation && policyDecision.reason !== null) {
        const confirmation = createConfirmation({
          tabId: input.tabId,
          channel: input.channel,
          url: parsed.href,
          causeId: meta.causeId,
          reason: policyDecision.reason,
          policy: policyDecision.policy,
          outsideAllowlist: policyDecision.outsideAllowlist,
          host: parsed.host,
        });
        return {
          ok: false,
          needsConfirmation: true,
          confirmation,
        };
      }

      try {
        await openUrl(parsed.href);
        await deps.recordLog({
          tabId: input.tabId,
          actor: meta.actor,
          capability: "external-links",
          method: "open",
          args: { url: safeLoggedUrl },
          durationMs: Date.now() - meta.started,
          status: "ok",
          causeId: meta.causeId,
        });
        return { ok: true, result: { url: parsed.href } };
      } catch (failure) {
        const error = failure instanceof Error ? failure.message : "Could not open external link.";
        await logError(input, meta, error, { url: safeLoggedUrl });
        return { ok: false, error };
      }
    },

    onStopCause(tabId, causeId) {
      for (const [token, confirmation] of confirmations) {
        if (confirmation.tabId === tabId && confirmation.causeId === causeId) {
          confirmations.delete(token);
        }
      }
    },

    onTabRemoved(tabId) {
      for (const [token, confirmation] of confirmations) {
        if (confirmation.tabId === tabId) confirmations.delete(token);
      }
      linkLimiter.clear(tabId);
    },

    dispose() {
      confirmations.clear();
      linkLimiter.clearAll();
    },
  };

  return { provider, confirm };
}
