import { randomUUID } from "node:crypto";
import type { Schema } from "effect";
import { MAX_APP_DRIVE_RESULT_BYTES, type AppWindowTools } from "@irudd-scope/protocol/apps";
import type {
  AppDriveAbortEvent,
  AppDriveActiveState,
  AppDriveCommandEvent,
  AppDriveStateEvent,
  AppLiveDriveAction,
  AppLiveDriveConfirmStateRequest,
  AppLiveDriveResultRequest,
  AppLiveDriveTraceEntry,
  AppLiveDriveTraceStatus,
  CapabilityActor,
  CapabilityLogStatus,
} from "./contract.ts";
import {
  boundDriveResultValue,
  normalizeReportedWebMcpTools,
  UI_NAVIGATE_TOOL,
  type NormalizedWebMcpTool,
} from "./webmcp-contract.ts";

export const LIVE_DRIVE_TIMEOUT_MS = 30_000;
export const LIVE_DRIVE_MAX_TIMEOUT_MS = 5 * 60_000;
export const LIVE_DRIVE_TRACE_LIMIT = 100;

export type LiveDriveErrorCode =
  | "not-mounted"
  | "busy"
  | "stopped"
  | "timeout"
  | "invalid"
  | "not-found"
  | "failed";

export class LiveDriveError extends Error {
  readonly code: LiveDriveErrorCode;
  constructor(code: LiveDriveErrorCode, message: string) {
    super(message);
    this.name = "LiveDriveError";
    this.code = code;
  }
}

export type LiveDriveTargetFrame = {
  readonly tabId: string;
  readonly channel: string;
  readonly windowId: string;
};

export type LiveDriveExecuteInput = {
  readonly tabId: string;
  readonly actor: CapabilityActor;
  readonly action: AppLiveDriveAction;
  readonly windowId?: string;
  readonly screen?: string;
  readonly steps?: readonly unknown[];
  readonly query?: Record<string, unknown>;
  readonly tool?: string;
  readonly args?: Record<string, unknown>;
  readonly causeId?: string;
  readonly signal?: AbortSignal;
  /** Optional saved screen names for validating `navigate`. */
  readonly availableScreens?: readonly string[];
};

export type LiveDriveExecuteResult = {
  readonly tabId: string;
  readonly windowId: string;
  readonly drive: AppLiveDriveAction;
  readonly tool: string;
  readonly causeId: string;
  readonly result: Schema.Json;
};

type StoredFrameTools = {
  readonly tabId: string;
  readonly windowId: string;
  readonly channel: string;
  readonly uiTools: NormalizedWebMcpTool[];
  readonly appTools: NormalizedWebMcpTool[];
  readonly rejected: string[];
};

type InFlightDrive = {
  readonly state: AppDriveActiveState;
  readonly channel: string;
  readonly summary: string;
  readonly loggedArgs: unknown;
  timer: ReturnType<typeof setTimeout> | null;
  readonly maxTimer: ReturnType<typeof setTimeout>;
  remainingMs: number;
  timerStartedAt: number | null;
  confirmPaused: boolean;
  readonly abortSignal?: AbortSignal;
  readonly onExternalAbort?: () => void;
  readonly resolve: (value: { ok: true; result: unknown } | { ok: false; error: string }) => void;
  readonly reject: (error: LiveDriveError) => void;
  settled: boolean;
  skipTrace: boolean;
};

export type LiveDriveCoordinatorDeps = {
  readonly findFrame: (tabId: string, windowId: string) => LiveDriveTargetFrame | undefined;
  readonly sendCommand: (event: AppDriveCommandEvent) => void;
  readonly sendAbort: (event: AppDriveAbortEvent) => void;
  readonly sendState: (event: AppDriveStateEvent) => void;
  readonly sendTrace: (entry: AppLiveDriveTraceEntry) => void;
  readonly onStopCause?: (tabId: string, causeId: string) => void;
  readonly recordLog: (entry: {
    tabId: string;
    actor: string;
    capability: string;
    method: string;
    args?: unknown;
    durationMs: number;
    status: CapabilityLogStatus;
    detail?: string | null;
    causeId?: string | null;
  }) => Promise<void>;
  readonly timeoutMs?: number;
  readonly maxTimeoutMs?: number;
};

function frameKey(tabId: string, windowId: string): string {
  return `${tabId}:${windowId}`;
}

/** Bounds any JSON-serializable drive result to 64 KiB UTF-8 bytes. */
export function boundDriveResult(
  value: unknown,
  maxBytes = MAX_APP_DRIVE_RESULT_BYTES,
): Schema.Json {
  return boundDriveResultValue(value, maxBytes) as Schema.Json;
}

function summarizeDriveAction(
  input: LiveDriveExecuteInput,
  toolName: string,
): {
  summary: string;
  loggedArgs: unknown;
} {
  if (input.action === "snapshot") {
    return {
      summary: "snapshot",
      loggedArgs: { windowId: input.windowId ?? "main" },
    };
  }
  if (input.action === "query") {
    const query = input.query ?? {};
    const parts = [query.within, query.text, query.kind].filter(
      (part): part is string => typeof part === "string" && part.length > 0,
    );
    return {
      summary: parts.length ? `query(${parts.join(", ")})` : "query",
      loggedArgs: { windowId: input.windowId ?? "main", ...query },
    };
  }
  if (input.action === "navigate") {
    return {
      summary: `navigate → ${input.screen ?? ""}`,
      loggedArgs: { windowId: input.windowId ?? "main", screen: input.screen ?? "" },
    };
  }
  if (input.action === "act") {
    const steps = Array.isArray(input.steps) ? input.steps : [];
    const previews = steps.slice(0, 3).map((step) => {
      if (!step || typeof step !== "object") return "step";
      const rec = step as Record<string, unknown>;
      const ref = typeof rec.ref === "string" ? rec.ref : "?";
      const act = typeof rec.action === "string" ? rec.action : "?";
      return `${act}(${ref})`;
    });
    const extra = steps.length > 3 ? ` +${steps.length - 3} more` : "";
    return {
      summary: `${previews.join(" → ")}${extra}`,
      loggedArgs: {
        windowId: input.windowId ?? "main",
        stepCount: steps.length,
        steps: previews,
      },
    };
  }
  return {
    summary: toolName,
    loggedArgs: {
      windowId: input.windowId ?? "main",
      tool: toolName,
      args: input.args ?? {},
    },
  };
}

function classifyActOutcome(result: unknown): {
  status: "ok" | "denied" | "error";
  detail: string | null;
} {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { status: "ok", detail: null };
  }
  const rec = result as Record<string, unknown>;
  if (rec.ok !== false) return { status: "ok", detail: null };
  const errObj =
    rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)
      ? (rec.error as Record<string, unknown>)
      : null;
  const message =
    typeof errObj?.message === "string"
      ? errObj.message
      : typeof rec.error === "string"
        ? rec.error
        : "Action failed.";
  const lower = message.toLowerCase();
  if (
    lower.includes("refused") ||
    lower.includes("needs a person") ||
    lower.includes("denied") ||
    lower.includes("cancelled") ||
    lower.includes("canceled")
  ) {
    return { status: "denied", detail: message };
  }
  return { status: "error", detail: message };
}

/**
 * Coordinates live WebMCP tool discovery, single-driver locking, abort/timeout handling,
 * causal tracing (`causeId`), and Debug Console live action traces across built-in chat,
 * external HTTP/CLI callers, and in-app models.
 */
export class LiveDriveCoordinator {
  private readonly frameTools = new Map<string, StoredFrameTools>();
  private readonly activeDrives = new Map<string, InFlightDrive>();
  private readonly traces = new Map<string, AppLiveDriveTraceEntry[]>();
  private readonly timeoutMs: number;
  private readonly maxTimeoutMs: number;

  constructor(private readonly deps: LiveDriveCoordinatorDeps) {
    this.timeoutMs = deps.timeoutMs ?? LIVE_DRIVE_TIMEOUT_MS;
    this.maxTimeoutMs = Math.max(this.timeoutMs, deps.maxTimeoutMs ?? LIVE_DRIVE_MAX_TIMEOUT_MS);
  }

  reportTools(input: {
    readonly tabId: string;
    readonly windowId: string;
    readonly channel: string;
    readonly uiTools: readonly unknown[];
    readonly appTools: readonly unknown[];
  }): { readonly acceptedAppTools: string[]; readonly rejectedAppTools: string[] } {
    const normalized = normalizeReportedWebMcpTools({
      uiTools: input.uiTools,
      appTools: input.appTools,
    });
    this.frameTools.set(frameKey(input.tabId, input.windowId), {
      tabId: input.tabId,
      windowId: input.windowId,
      channel: input.channel,
      uiTools: normalized.uiTools,
      appTools: normalized.appTools,
      rejected: normalized.rejected,
    });
    return {
      acceptedAppTools: normalized.appTools.map((tool) => tool.name),
      rejectedAppTools: normalized.rejected,
    };
  }

  clearFrame(tabId: string, channel: string, windowId?: string): void {
    for (const [key, stored] of this.frameTools) {
      if (
        stored.tabId === tabId &&
        (stored.channel === channel || (windowId !== undefined && stored.windowId === windowId))
      ) {
        this.frameTools.delete(key);
      }
    }
    const active = this.activeDrives.get(tabId);
    if (
      active &&
      (active.channel === channel || (windowId !== undefined && active.state.windowId === windowId))
    ) {
      this.abortActive(tabId, "failed", "The app frame reloaded or closed while being driven.");
    }
  }

  clearTab(tabId: string): void {
    for (const [key, stored] of this.frameTools) {
      if (stored.tabId === tabId) this.frameTools.delete(key);
    }
    this.abortActive(tabId, "stopped", "The app tab closed while being driven.", {
      skipTrace: true,
    });
    this.traces.delete(tabId);
  }

  activeForTab(tabId: string): AppDriveActiveState | null {
    return this.activeDrives.get(tabId)?.state ?? null;
  }

  /** Refuses code edits (`edit_prototype`) while a live UI drive is running on that tab. */
  checkCodeEditAllowed(tabId: string): string | null {
    const active = this.activeDrives.get(tabId);
    if (!active) return null;
    return `Cannot edit this app's code while a live UI drive is running (${active.state.actor}). Wait for the drive to finish or click Stop first.`;
  }

  listToolsForTab(tabId: string, mountedWindows: readonly string[]): AppWindowTools[] {
    const orderedWindows = [
      ...(mountedWindows.includes("main") ? ["main"] : []),
      ...mountedWindows.filter((id) => id !== "main").sort(),
    ];
    return orderedWindows.map((windowId) => {
      const stored = this.frameTools.get(frameKey(tabId, windowId));
      const uiTools: NormalizedWebMcpTool[] = stored ? [...stored.uiTools] : [];
      if (windowId === "main" && !uiTools.some((tool) => tool.name === UI_NAVIGATE_TOOL.name)) {
        uiTools.push(UI_NAVIGATE_TOOL);
      }
      const appTools = stored ? stored.appTools : [];
      return {
        windowId,
        tools: [...uiTools, ...appTools].map((tool) => ({
          name: tool.name,
          namespace: tool.namespace,
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, Schema.Json>,
        })),
      };
    });
  }

  readTrace(tabId: string): AppLiveDriveTraceEntry[] {
    return [...(this.traces.get(tabId) ?? [])];
  }

  clearTrace(tabId: string): void {
    this.traces.delete(tabId);
  }

  private pushTrace(entry: AppLiveDriveTraceEntry): void {
    const list = this.traces.get(entry.tabId) ?? [];
    const index = list.findIndex((item) => item.driveId === entry.driveId);
    const next =
      index >= 0
        ? [...list.slice(0, index), entry, ...list.slice(index + 1)]
        : [entry, ...list].slice(0, LIVE_DRIVE_TRACE_LIMIT);
    this.traces.set(entry.tabId, next);
    this.deps.sendTrace(entry);
  }

  private startExecutionTimer(tabId: string, active: InFlightDrive): void {
    if (active.timer !== null) clearTimeout(active.timer);
    active.timerStartedAt = Date.now();
    active.timer = setTimeout(() => {
      this.abortActive(
        tabId,
        "timeout",
        `Live drive timed out after ${Math.round(this.timeoutMs / 1000)} seconds.`,
      );
    }, active.remainingMs);
  }

  setConfirmPending(input: AppLiveDriveConfirmStateRequest): void {
    const active = this.activeDrives.get(input.tabId);
    if (!active || active.settled) return;
    if (active.state.driveId !== input.driveId || active.channel !== input.channel) return;
    if (input.pending) {
      if (active.confirmPaused) return;
      active.confirmPaused = true;
      if (active.timer !== null) {
        clearTimeout(active.timer);
        active.timer = null;
      }
      if (active.timerStartedAt !== null) {
        const elapsed = Math.max(0, Date.now() - active.timerStartedAt);
        active.remainingMs = Math.max(1, active.remainingMs - elapsed);
        active.timerStartedAt = null;
      }
      return;
    }
    if (!active.confirmPaused) return;
    active.confirmPaused = false;
    this.startExecutionTimer(input.tabId, active);
  }

  private abortActive(
    tabId: string,
    code: LiveDriveErrorCode,
    message: string,
    options?: { readonly skipTrace?: boolean },
  ): boolean {
    const active = this.activeDrives.get(tabId);
    if (!active || active.settled) return false;
    active.settled = true;
    if (options?.skipTrace) active.skipTrace = true;
    if (active.timer !== null) {
      clearTimeout(active.timer);
      active.timer = null;
    }
    clearTimeout(active.maxTimer);
    if (active.abortSignal && active.onExternalAbort) {
      active.abortSignal.removeEventListener("abort", active.onExternalAbort);
    }
    this.activeDrives.delete(tabId);
    active.reject(new LiveDriveError(code, message));
    try {
      this.deps.onStopCause?.(tabId, active.state.causeId);
    } catch {
      // Ignore cleanup errors after rejecting the caller.
    }
    try {
      this.deps.sendAbort({
        tabId,
        driveId: active.state.driveId,
        channel: active.channel,
        windowId: active.state.windowId,
      });
    } catch {
      // Ignore IPC errors if the window is already gone.
    }
    try {
      this.deps.sendState({ tabId, active: null });
    } catch {
      // Ignore IPC errors if the window is already gone.
    }
    return true;
  }

  stop(tabId: string, reason = "Stopped by person."): boolean {
    return this.abortActive(tabId, "stopped", reason);
  }

  stopIfActorPrefix(tabId: string, prefix: string, reason: string): boolean {
    const active = this.activeDrives.get(tabId);
    if (!active || !active.state.actor.startsWith(prefix)) return false;
    return this.abortActive(tabId, "stopped", reason);
  }

  receiveResult(input: AppLiveDriveResultRequest): void {
    const active = this.activeDrives.get(input.tabId);
    if (!active || active.settled) return;
    if (active.state.driveId !== input.driveId || active.channel !== input.channel) return;
    active.settled = true;
    if (active.timer !== null) {
      clearTimeout(active.timer);
      active.timer = null;
    }
    clearTimeout(active.maxTimer);
    if (active.abortSignal && active.onExternalAbort) {
      active.abortSignal.removeEventListener("abort", active.onExternalAbort);
    }
    this.activeDrives.delete(input.tabId);
    if (input.ok) {
      active.resolve({ ok: true, result: input.result });
    } else {
      active.resolve({ ok: false, error: input.error ?? "Live drive step failed." });
    }
    try {
      this.deps.sendState({ tabId: input.tabId, active: null });
    } catch {
      // Ignore IPC errors if the window is already gone.
    }
  }

  async execute(input: LiveDriveExecuteInput): Promise<LiveDriveExecuteResult> {
    const windowId = input.windowId ?? "main";
    const targetFrame = this.deps.findFrame(input.tabId, windowId);
    if (!targetFrame) {
      throw new LiveDriveError(
        "not-mounted",
        windowId === "main"
          ? "This app tab is not currently mounted. Open or show the app tab in Scope before driving it."
          : `Floating window "${windowId}" is not currently open in this app.`,
      );
    }

    const existing = this.activeDrives.get(input.tabId);
    if (existing) {
      throw new LiveDriveError(
        "busy",
        `Another driver (${existing.state.actor}) is already driving this app. Wait for it to finish or click Stop.`,
      );
    }

    let exposedToolName: string;
    let rawToolName: string | undefined;

    if (input.action === "snapshot") {
      exposedToolName = "ui_snapshot";
    } else if (input.action === "query") {
      exposedToolName = "ui_query";
    } else if (input.action === "act") {
      if (!Array.isArray(input.steps) || input.steps.length === 0) {
        throw new LiveDriveError("invalid", 'Action "act" requires a non-empty `steps` array.');
      }
      exposedToolName = "ui_act";
    } else if (input.action === "navigate") {
      if (typeof input.screen !== "string" || input.screen.trim().length === 0) {
        throw new LiveDriveError("invalid", 'Action "navigate" requires a saved `screen` name.');
      }
      if (input.availableScreens && !input.availableScreens.includes(input.screen)) {
        throw new LiveDriveError(
          "not-found",
          `There is no saved screen named "${input.screen}". Available screens: ${
            input.availableScreens.length ? input.availableScreens.join(", ") : "none"
          }.`,
        );
      }
      exposedToolName = "ui_navigate";
    } else if (input.action === "call_tool") {
      if (typeof input.tool !== "string" || !input.tool.startsWith("app_")) {
        throw new LiveDriveError(
          "invalid",
          'Action "call_tool" requires a registered custom tool name starting with "app_".',
        );
      }
      const stored = this.frameTools.get(frameKey(input.tabId, windowId));
      const matched = stored?.appTools.find((entry) => entry.name === input.tool);
      if (!matched) {
        const available = stored?.appTools.map((entry) => entry.name) ?? [];
        throw new LiveDriveError(
          "not-found",
          `Custom WebMCP tool "${input.tool}" is not registered in window "${windowId}".${
            available.length ? ` Available tools: ${available.join(", ")}.` : ""
          }`,
        );
      }
      exposedToolName = matched.name;
      rawToolName = matched.rawName;
    } else {
      throw new LiveDriveError("invalid", `Unknown live drive action: ${String(input.action)}`);
    }

    if (input.signal?.aborted) {
      throw new LiveDriveError("stopped", "Live drive was cancelled before starting.");
    }

    const startedAt = Date.now();
    const driveId = randomUUID();
    const causeId = input.causeId ?? `drive-${randomUUID().slice(0, 12)}`;
    const { summary, loggedArgs } = summarizeDriveAction(input, exposedToolName);
    const activeState: AppDriveActiveState = {
      driveId,
      actor: input.actor,
      action: input.action,
      tool: exposedToolName,
      windowId,
      causeId,
      startedAt,
    };

    this.pushTrace({
      driveId,
      tabId: input.tabId,
      timestamp: startedAt,
      actor: input.actor,
      action: input.action,
      tool: exposedToolName,
      summary,
      windowId,
      status: "running",
      causeId,
    });

    let inFlightRef: InFlightDrive | undefined;
    const outcome = await new Promise<{ ok: true; result: unknown } | { ok: false; error: string }>(
      (resolve, reject) => {
        const maxTimer = setTimeout(() => {
          this.abortActive(
            input.tabId,
            "timeout",
            `Live drive timed out after ${Math.round(this.maxTimeoutMs / 1000)} seconds while waiting for confirmation.`,
          );
        }, this.maxTimeoutMs);

        const onExternalAbort = () => {
          this.abortActive(input.tabId, "stopped", "Live drive was cancelled by caller.");
        };
        if (input.signal) {
          input.signal.addEventListener("abort", onExternalAbort, { once: true });
        }

        const inFlight: InFlightDrive = {
          state: activeState,
          channel: targetFrame.channel,
          summary,
          loggedArgs,
          timer: null,
          maxTimer,
          remainingMs: this.timeoutMs,
          timerStartedAt: null,
          confirmPaused: false,
          abortSignal: input.signal,
          onExternalAbort,
          resolve,
          reject,
          settled: false,
          skipTrace: false,
        };
        inFlightRef = inFlight;
        this.activeDrives.set(input.tabId, inFlight);
        this.startExecutionTimer(input.tabId, inFlight);

        try {
          this.deps.sendState({ tabId: input.tabId, active: activeState });
          this.deps.sendCommand({
            tabId: input.tabId,
            driveId,
            channel: targetFrame.channel,
            windowId,
            causeId,
            action: input.action,
            ...(input.screen !== undefined ? { screen: input.screen } : {}),
            ...(input.steps !== undefined ? { steps: input.steps } : {}),
            ...(input.query !== undefined ? { query: input.query } : {}),
            ...(rawToolName !== undefined ? { tool: rawToolName } : {}),
            ...(input.args !== undefined ? { args: input.args } : {}),
          });
        } catch (error) {
          this.abortActive(
            input.tabId,
            "failed",
            error instanceof Error ? error.message : "Could not send live drive command to frame.",
          );
        }
      },
    ).catch(async (error: unknown) => {
      const driveError =
        error instanceof LiveDriveError
          ? error
          : new LiveDriveError("failed", error instanceof Error ? error.message : String(error));
      const durationMs = Date.now() - startedAt;
      const traceStatus: AppLiveDriveTraceStatus =
        driveError.code === "stopped" ? "stopped" : "error";
      const logStatus: CapabilityLogStatus = driveError.code === "stopped" ? "denied" : "error";
      if (!inFlightRef?.skipTrace) {
        this.pushTrace({
          driveId,
          tabId: input.tabId,
          timestamp: startedAt,
          actor: input.actor,
          action: input.action,
          tool: exposedToolName,
          summary,
          windowId,
          status: traceStatus,
          causeId,
          durationMs,
          detail: driveError.message,
        });
      }
      await this.deps
        .recordLog({
          tabId: input.tabId,
          actor: input.actor,
          capability: "ui",
          method: exposedToolName,
          args: loggedArgs,
          durationMs,
          status: logStatus,
          detail: driveError.message,
          causeId,
        })
        .catch(() => {});
      throw driveError;
    });

    const durationMs = Date.now() - startedAt;
    if (!outcome.ok) {
      this.pushTrace({
        driveId,
        tabId: input.tabId,
        timestamp: startedAt,
        actor: input.actor,
        action: input.action,
        tool: exposedToolName,
        summary,
        windowId,
        status: "error",
        causeId,
        durationMs,
        detail: outcome.error,
      });
      await this.deps
        .recordLog({
          tabId: input.tabId,
          actor: input.actor,
          capability: "ui",
          method: exposedToolName,
          args: loggedArgs,
          durationMs,
          status: "error",
          detail: outcome.error,
          causeId,
        })
        .catch(() => {});
      throw new LiveDriveError("failed", outcome.error);
    }

    const boundedResult = boundDriveResult(outcome.result);
    const classified =
      input.action === "act"
        ? classifyActOutcome(boundedResult)
        : { status: "ok" as const, detail: null };

    this.pushTrace({
      driveId,
      tabId: input.tabId,
      timestamp: startedAt,
      actor: input.actor,
      action: input.action,
      tool: exposedToolName,
      summary,
      windowId,
      status: classified.status,
      causeId,
      durationMs,
      ...(classified.detail ? { detail: classified.detail } : {}),
    });

    await this.deps
      .recordLog({
        tabId: input.tabId,
        actor: input.actor,
        capability: "ui",
        method: exposedToolName,
        args: loggedArgs,
        durationMs,
        status: classified.status,
        detail: classified.detail,
        causeId,
      })
      .catch(() => {});

    return {
      tabId: input.tabId,
      windowId,
      drive: input.action,
      tool: exposedToolName,
      causeId,
      result: boundedResult,
    };
  }

  dispose(): void {
    for (const tabId of [...this.activeDrives.keys()]) {
      this.abortActive(tabId, "stopped", "Scope is shutting down.", { skipTrace: true });
    }
    this.frameTools.clear();
    this.traces.clear();
  }
}
