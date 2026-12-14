import { randomUUID } from "node:crypto";
import { APP_CARD_ID } from "../../canvas-records/contract.ts";
import type { ArtifactStore } from "../../library/store.ts";
import { prototypeParts } from "../../prototype/assemble.ts";
import type { InvokeAppCapabilityRequest, InvokeAppCapabilityResult } from "../contract.ts";
import {
  asPlainObject,
  type CapabilityInvokeMeta,
  type CapabilityLogInput,
  type CapabilityProvider,
} from "../provider.ts";
import { appWindowRequest, MAX_FLOATING_WINDOWS, windowJSON } from "../window-content.ts";

type WindowReservationContext = {
  readonly id: string;
  readonly commit: () => void;
};

export type WindowsProviderDeps = {
  readonly artifacts: ArtifactStore;
  readonly recordLog: (entry: CapabilityLogInput) => Promise<void>;
  readonly clearNonMainFrames: (tabId: string) => void;
};

function summarizeWindowArgs(method: string, args: unknown): Record<string, unknown> {
  const obj = asPlainObject(args);
  if (method === "open") {
    return {
      ...(typeof obj.screen === "string" ? { screen: obj.screen } : {}),
      ...(typeof obj.title === "string" ? { title: obj.title } : {}),
    };
  }
  if (method === "close") {
    return typeof obj.id === "string" ? { id: obj.id } : {};
  }
  return {};
}

export function createWindowsProvider(deps: WindowsProviderDeps): CapabilityProvider {
  const openWindows = new Map<string, Set<string>>();

  function windowSet(tabId: string): Set<string> {
    let set = openWindows.get(tabId);
    if (!set) {
      set = new Set();
      openWindows.set(tabId, set);
    }
    return set;
  }

  async function logError(
    input: InvokeAppCapabilityRequest,
    meta: CapabilityInvokeMeta,
    detail: string,
  ): Promise<void> {
    await deps.recordLog({
      tabId: input.tabId,
      actor: meta.actor,
      capability: "windows",
      method: input.method,
      args: summarizeWindowArgs(input.method, input.args),
      durationMs: Date.now() - meta.started,
      status: "error",
      detail,
      causeId: meta.causeId,
    });
  }

  async function invokeOpen(
    input: InvokeAppCapabilityRequest,
    meta: CapabilityInvokeMeta,
  ): Promise<InvokeAppCapabilityResult> {
    let params: ReturnType<typeof appWindowRequest>;
    try {
      params = appWindowRequest(input.args);
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "Invalid window options.";
      await logError(input, meta, error);
      return { ok: false, error };
    }

    const reservation = meta.reservationContext as WindowReservationContext | undefined;
    if (!reservation) {
      const error = `Close a window before opening another. Up to ${MAX_FLOATING_WINDOWS} windows are supported.`;
      await logError(input, meta, error);
      return { ok: false, error };
    }
    const { id } = reservation;

    const card = await deps.artifacts.canvases.card(input.tabId, APP_CARD_ID);
    const stillEnabled = await deps.artifacts.appCapabilities.isEnabled(input.tabId, "windows");
    if (!stillEnabled || !openWindows.get(input.tabId)?.has(id)) {
      const error = 'Capability "windows" is turned off for this app.';
      await deps.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "windows",
        method: "open",
        args: { screen: params.screen },
        durationMs: Date.now() - meta.started,
        status: "denied",
        detail: error,
        causeId: meta.causeId,
      });
      return { ok: false, denied: true, error };
    }

    const parts = card ? prototypeParts(card.content) : null;
    const screenRecord = parts?.screens.find((entry) => entry.name === params.screen);
    if (!screenRecord) {
      const error = `There is no saved screen named "${params.screen}".`;
      await logError(input, meta, error);
      return { ok: false, error };
    }

    reservation.commit();
    const title = params.title ?? screenRecord.title ?? screenRecord.name;
    await deps.recordLog({
      tabId: input.tabId,
      actor: meta.actor,
      capability: "windows",
      method: "open",
      args: { screen: params.screen, title },
      durationMs: Date.now() - meta.started,
      status: "ok",
      causeId: meta.causeId,
    });
    return {
      ok: true,
      result: { id, screen: params.screen, title, context: params.context },
    };
  }

  async function invokeClose(
    input: InvokeAppCapabilityRequest,
    meta: CapabilityInvokeMeta,
  ): Promise<InvokeAppCapabilityResult> {
    const rawId =
      input.args && typeof input.args === "object" && "id" in input.args
        ? (input.args as { id?: unknown }).id
        : undefined;
    if (rawId !== undefined && typeof rawId !== "string") {
      const error = "Window ID must be a string.";
      await logError(input, meta, error);
      return { ok: false, error };
    }
    const targetId = rawId ?? meta.frame.windowId;
    const closed =
      Boolean(targetId) &&
      targetId !== "main" &&
      Boolean(openWindows.get(input.tabId)?.delete(targetId));
    if (closed) {
      await deps.recordLog({
        tabId: input.tabId,
        actor: meta.actor,
        capability: "windows",
        method: "close",
        args: { id: targetId },
        durationMs: Date.now() - meta.started,
        status: "ok",
        causeId: meta.causeId,
      });
    }
    return { ok: true, result: { id: rawId ?? targetId } };
  }

  async function invokeBroadcast(
    input: InvokeAppCapabilityRequest,
    meta: CapabilityInvokeMeta,
  ): Promise<InvokeAppCapabilityResult> {
    const rawValue =
      input.args && typeof input.args === "object" && "value" in input.args
        ? (input.args as { value: unknown }).value
        : input.args;
    let payload: unknown;
    try {
      payload = windowJSON(rawValue ?? null);
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "Invalid broadcast payload.";
      await logError(input, meta, error);
      return { ok: false, error };
    }
    return { ok: true, result: payload };
  }

  return {
    id: "windows",

    summarizeArgs(method, args) {
      return summarizeWindowArgs(method, args);
    },

    async validateFrame(tabId, windowId) {
      if (windowId === "main") return;
      const enabled = await deps.artifacts.appCapabilities.isEnabled(tabId, "windows");
      if (!enabled) {
        throw new Error('Capability "windows" is turned off for this app.');
      }
      if (!openWindows.get(tabId)?.has(windowId)) {
        throw new Error("Unknown floating window.");
      }
    },

    reserve(input) {
      if (input.method !== "open") return { ok: true };
      const existing = openWindows.get(input.tabId);
      if (existing && existing.size >= MAX_FLOATING_WINDOWS) {
        try {
          appWindowRequest(input.args);
        } catch (failure) {
          return {
            ok: false,
            error: failure instanceof Error ? failure.message : "Invalid window options.",
          };
        }
        return {
          ok: false,
          error: `Close a window before opening another. Up to ${MAX_FLOATING_WINDOWS} windows are supported.`,
        };
      }
      const set = windowSet(input.tabId);
      const id = randomUUID();
      set.add(id);
      let committed = false;
      const context: WindowReservationContext = {
        id,
        commit: () => {
          committed = true;
        },
      };
      return {
        ok: true,
        context,
        release: () => {
          if (committed) return;
          set.delete(id);
          const current = openWindows.get(input.tabId);
          current?.delete(id);
          if (current && current.size === 0) {
            openWindows.delete(input.tabId);
          }
        },
      };
    },

    async invoke(input, meta) {
      if (input.method === "open") return invokeOpen(input, meta);
      if (input.method === "close") return invokeClose(input, meta);
      if (input.method === "broadcast") return invokeBroadcast(input, meta);
      const error = `Unknown windows method: ${input.method}`;
      await logError(input, meta, error);
      return { ok: false, error };
    },

    onGrantChanged({ tabId, enabled }) {
      if (!enabled) {
        openWindows.delete(tabId);
        deps.clearNonMainFrames(tabId);
      }
    },

    onFrameRemoved(tabId, _channel, windowId, options) {
      if (!options?.replaced && windowId && windowId !== "main") {
        openWindows.get(tabId)?.delete(windowId);
      }
    },

    onTabRemoved(tabId) {
      openWindows.delete(tabId);
    },

    dispose() {
      openWindows.clear();
    },
  };
}
