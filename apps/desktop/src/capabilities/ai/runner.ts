import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppWindowTools } from "@irudd-scope/protocol/apps";
import type { ArtifactStore } from "../../library/store.ts";
import type { SettingsView } from "../../settings.ts";
import type {
  AppAiRunResult,
  AppAiStreamEvent,
  AppAiToolCallSummary,
  CapabilityActor,
  CapabilityLogStatus,
  InvokeAppCapabilityResult,
} from "../contract.ts";
import { buildAppGitHubWorkspaceAgentTools } from "../github-workspace/agent-tools.ts";
import {
  LiveDriveError,
  type LiveDriveExecuteInput,
  type LiveDriveExecuteResult,
} from "../live-drive.ts";
import { buildAppVfsAgentTools } from "../vfs/agent-tools.ts";
import type { VfsAuthor } from "../vfs/types.ts";
import { boundDriveResultValue } from "../webmcp-contract.ts";
import {
  AI_MODEL_ROLES,
  AI_TOOL_TIMEOUT_MS,
  canonicalJson,
  DEFAULT_AI_MAX_STEPS,
  effectiveSpendCaps,
  formatUsd,
  MAX_AI_INPUT_BYTES,
  MAX_AI_MESSAGES,
  MAX_AI_STEPS,
  MAX_AI_SYSTEM_BYTES,
  MAX_AI_TOOL_CALLS_PER_STEP,
  MAX_AI_TOOL_RESULT_BYTES,
  MAX_AI_TOOLS,
  MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS,
  readAppAiCapabilityConfig,
  resolveModelForRole,
  toModelActor,
  utcDayKey,
  type AiModelRole,
} from "./config.ts";
import {
  createOpenRouterAiClient,
  OpenRouterHttpError,
  type OpenRouterAiClient,
  type OpenRouterMessage,
  type OpenRouterToolDefinition,
} from "./openrouter.ts";
import {
  buildCachedWebSearch,
  formatWebSearchDetailReply,
  formatWebSearchPageReply,
  parseWebSearchInput,
  serializeBoundedWebSearchReply,
  WEB_SEARCH_TOOL_DEFINITION,
  WEB_SEARCH_TOOL_NAME,
  WebSearchCache,
} from "./web-search.ts";

class FatalRunError extends Error {
  readonly code: string;
  readonly denied: boolean;

  constructor(message: string, code: string, denied = false) {
    super(message);
    this.name = "FatalRunError";
    this.code = code;
    this.denied = denied;
  }
}

export const INTERRUPTED_DETAIL = "interrupted, charge uncertain, no retry";

const EARLY_ABORT_TTL_MS = 60_000;
const MAX_EARLY_ABORTS = 256;

function earlyAbortKey(tabId: string, channel: string, runId: string): string {
  return `${tabId}\0${channel}\0${runId}`;
}

function roundUsd(amount: number): number {
  return Math.max(0, Math.round(amount * 1_000_000) / 1_000_000);
}

const textEncoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function safeSliceEnd(text: string, end: number): number {
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      return end - 1;
    }
  }
  return end;
}

/**
 * Caps a tool result string so its JSON-escaped UTF-8 byte length stays strictly
 * within `maxJsonBytes` (default 64 KiB).
 */
export function capToolResultText(raw: unknown, maxJsonBytes = MAX_AI_TOOL_RESULT_BYTES): string {
  const initial = typeof raw === "string" ? raw : (JSON.stringify(raw ?? null) ?? "null");
  if (utf8Bytes(JSON.stringify(initial)) <= maxJsonBytes) {
    return initial;
  }
  const bounded = boundDriveResultValue(raw, maxJsonBytes);
  const candidate = typeof bounded === "string" ? bounded : JSON.stringify(bounded);
  if (utf8Bytes(JSON.stringify(candidate)) <= maxJsonBytes) {
    return candidate;
  }
  const byteLength = utf8Bytes(initial);
  const makeEnvelope = (preview: string) =>
    JSON.stringify({ truncated: true, byteLength, maxBytes: maxJsonBytes, preview });
  if (utf8Bytes(JSON.stringify(makeEnvelope("…"))) > maxJsonBytes) {
    return JSON.stringify({ truncated: true, byteLength, maxBytes: maxJsonBytes });
  }
  let lo = 0;
  let hi = initial.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const end = safeSliceEnd(initial, mid);
    const env = makeEnvelope(`${initial.slice(0, end)}…`);
    if (utf8Bytes(JSON.stringify(env)) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  return makeEnvelope(`${initial.slice(0, safeSliceEnd(initial, lo))}…`);
}

function zodFieldsToJsonSchema(fields: z.ZodRawShape): Record<string, unknown> {
  const raw = z.toJSONSchema(z.object(fields)) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = raw;
  return rest;
}

type ParsedAiRunInput = {
  readonly method: "run" | "complete";
  readonly runId: string;
  readonly role: AiModelRole;
  readonly system?: string;
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
  readonly tools: readonly string[];
  readonly maxSteps: number;
  readonly temperature?: number;
  readonly maxTokens?: number;
};

function parseAiRunInput(
  method: string,
  rawArgs: unknown,
  fallbackRunId: string,
): { ok: true; value: ParsedAiRunInput } | { ok: false; error: string } {
  if (method !== "run" && method !== "complete") {
    return { ok: false, error: `Unknown ai method: ${method}` };
  }
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { ok: false, error: `ai.${method} requires an options object.` };
  }
  const obj = rawArgs as Record<string, unknown>;
  const runId =
    typeof obj.runId === "string" && obj.runId.length > 0 && obj.runId.length <= 128
      ? obj.runId
      : fallbackRunId;

  const rawRole = obj.role ?? "fast";
  if (typeof rawRole !== "string" || !AI_MODEL_ROLES.includes(rawRole as AiModelRole)) {
    return { ok: false, error: 'Model role must be "fast" or "smart".' };
  }
  const role = rawRole as AiModelRole;

  let system: string | undefined;
  if (obj.system !== undefined && obj.system !== null) {
    if (typeof obj.system !== "string") {
      return { ok: false, error: "system prompt must be a string." };
    }
    if (utf8Bytes(obj.system) > MAX_AI_SYSTEM_BYTES) {
      return {
        ok: false,
        error: `system prompt exceeds maximum size of ${MAX_AI_SYSTEM_BYTES} bytes.`,
      };
    }
    system = obj.system;
  }

  const messages: { role: "user" | "assistant"; content: string }[] = [];
  if (obj.messages !== undefined) {
    if (!Array.isArray(obj.messages)) {
      return { ok: false, error: "messages must be an array." };
    }
    if (obj.messages.length > MAX_AI_MESSAGES) {
      return {
        ok: false,
        error: `messages cannot exceed ${MAX_AI_MESSAGES} entries.`,
      };
    }
    for (const item of obj.messages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: "Each message must be an object with role and content." };
      }
      const rec = item as Record<string, unknown>;
      if (rec.role !== "user" && rec.role !== "assistant") {
        return { ok: false, error: 'Message role must be "user" or "assistant".' };
      }
      if (typeof rec.content !== "string") {
        return { ok: false, error: "Message content must be a string." };
      }
      messages.push({ role: rec.role, content: rec.content });
    }
  }

  if (obj.prompt !== undefined && obj.prompt !== null) {
    if (typeof obj.prompt !== "string" || obj.prompt.length === 0) {
      return { ok: false, error: "prompt must be a non-empty string." };
    }
    if (messages.length >= MAX_AI_MESSAGES) {
      return {
        ok: false,
        error: `messages cannot exceed ${MAX_AI_MESSAGES} entries.`,
      };
    }
    messages.push({ role: "user", content: obj.prompt });
  }

  if (messages.length === 0) {
    return { ok: false, error: `ai.${method} requires at least one message or prompt.` };
  }

  let totalBytes = system ? utf8Bytes(system) : 0;
  for (const msg of messages) {
    totalBytes += utf8Bytes(msg.content);
    if (totalBytes > MAX_AI_INPUT_BYTES) {
      return {
        ok: false,
        error: `Combined prompt and messages exceed maximum size of ${MAX_AI_INPUT_BYTES} bytes.`,
      };
    }
  }

  const tools: string[] = [];
  if (obj.tools !== undefined && obj.tools !== null) {
    if (method === "complete") {
      if (!Array.isArray(obj.tools) || obj.tools.length > 0) {
        return { ok: false, error: "ai.complete does not accept tools; use ai.run instead." };
      }
    } else {
      if (!Array.isArray(obj.tools)) {
        return { ok: false, error: "tools must be an array of tool names." };
      }
      const seen = new Set<string>();
      for (const rawTool of obj.tools) {
        if (typeof rawTool !== "string" || rawTool.trim().length === 0) {
          return { ok: false, error: "Each requested tool name must be a non-empty string." };
        }
        const trimmed = rawTool.trim();
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        tools.push(trimmed);
        if (tools.length > MAX_AI_TOOLS) {
          return { ok: false, error: `Cannot request more than ${MAX_AI_TOOLS} tools per run.` };
        }
      }
    }
  }

  let maxSteps = method === "complete" ? 1 : DEFAULT_AI_MAX_STEPS;
  if (obj.maxSteps !== undefined && obj.maxSteps !== null) {
    if (method === "complete") {
      if (obj.maxSteps !== 1) {
        return { ok: false, error: "ai.complete is limited to 1 step; use ai.run for tool loops." };
      }
    } else if (
      typeof obj.maxSteps !== "number" ||
      !Number.isInteger(obj.maxSteps) ||
      obj.maxSteps < 1 ||
      obj.maxSteps > MAX_AI_STEPS
    ) {
      return { ok: false, error: `maxSteps must be an integer between 1 and ${MAX_AI_STEPS}.` };
    } else {
      maxSteps = obj.maxSteps;
    }
  }

  let temperature: number | undefined;
  if (obj.temperature !== undefined && obj.temperature !== null) {
    if (
      typeof obj.temperature !== "number" ||
      !Number.isFinite(obj.temperature) ||
      obj.temperature < 0 ||
      obj.temperature > 2
    ) {
      return { ok: false, error: "temperature must be a finite number between 0 and 2." };
    }
    temperature = obj.temperature;
  }

  let maxTokens: number | undefined;
  if (obj.maxTokens !== undefined && obj.maxTokens !== null) {
    if (
      typeof obj.maxTokens !== "number" ||
      !Number.isInteger(obj.maxTokens) ||
      obj.maxTokens < 1 ||
      obj.maxTokens > 16384
    ) {
      return { ok: false, error: "maxTokens must be an integer between 1 and 16384." };
    }
    maxTokens = obj.maxTokens;
  }

  return {
    ok: true,
    value: {
      method,
      runId,
      role,
      ...(system !== undefined ? { system } : {}),
      messages,
      tools,
      maxSteps,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    },
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  timeoutMessage: string,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      cb();
    };
    const onAbort = () => finish(() => reject(new Error("Aborted")));
    const timer = setTimeout(() => finish(() => reject(new Error(timeoutMessage))), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

type ActiveAiRunSlot = {
  readonly token: symbol;
  readonly tabId: string;
  readonly channel: string;
  readonly windowId: string;
  readonly runId: string;
  causeId: string;
  actor: VfsAuthor;
  readonly abortController: AbortController;
  abortReason: string | null;
  abortStatus: CapabilityLogStatus;
};

export type ActiveAiRunInfo = {
  readonly tabId: string;
  readonly runId: string;
  readonly channel: string;
  readonly windowId: string;
  readonly causeId: string;
  readonly actor: CapabilityActor;
};

export type AiRunnerDeps = {
  readonly artifacts: ArtifactStore;
  readonly readSettings: () => SettingsView;
  readonly getApiKey: () => Promise<string | undefined>;
  readonly readDailySpend: (
    tabId: string,
    dayUtc: string,
  ) => Promise<{ globalUsd: number; appUsd: number }>;
  readonly recordSpend: (entry: {
    readonly dayUtc: string;
    readonly tabId: string;
    readonly runId: string;
    readonly model: string;
    readonly generationId: string | null;
    readonly costUsd: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly createdAt: number;
  }) => Promise<void>;
  readonly isActiveTab: (tabId: string) => boolean;
  readonly checkVfsAccess?: (tabId: string) => Promise<string | null>;
  readonly listWindowWebMcpTools: (tabId: string, windowId: string) => AppWindowTools | undefined;
  readonly executeWebMcpTool: (
    input: Omit<LiveDriveExecuteInput, "availableScreens">,
  ) => Promise<LiveDriveExecuteResult>;
  readonly sendStreamEvent: (payload: {
    readonly tabId: string;
    readonly channel: string;
    readonly runId: string;
    readonly event: AppAiStreamEvent;
  }) => void;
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
  readonly openRouter?: OpenRouterAiClient;
  readonly now?: () => number;
  readonly toolTimeoutMs?: number;
};

type ResolvedToolExecutor = {
  readonly definition: OpenRouterToolDefinition;
  readonly execute: (
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; text: string }>;
};

export class AppAiRunner {
  private readonly activeRuns = new Map<string, ActiveAiRunSlot>();
  private readonly earlyAborts = new Map<string, number>();
  private readonly pendingSpend = new Map<
    symbol,
    { readonly tabId: string; readonly dayUtc: string; readonly amountUsd: number }
  >();
  private readonly webSearchCache = new WebSearchCache();
  private readonly openRouter: OpenRouterAiClient;
  private readonly now: () => number;
  private readonly toolTimeoutMs: number;

  constructor(private readonly deps: AiRunnerDeps) {
    this.openRouter = deps.openRouter ?? createOpenRouterAiClient();
    this.now = deps.now ?? (() => Date.now());
    this.toolTimeoutMs = deps.toolTimeoutMs ?? AI_TOOL_TIMEOUT_MS;
  }

  private pruneEarlyAborts(nowMs: number): void {
    for (const [key, expiresAt] of this.earlyAborts) {
      if (expiresAt <= nowMs) this.earlyAborts.delete(key);
    }
    while (this.earlyAborts.size >= MAX_EARLY_ABORTS) {
      const oldest = this.earlyAborts.keys().next().value;
      if (oldest === undefined) break;
      this.earlyAborts.delete(oldest);
    }
  }

  private reservedSpendFor(tabId: string, dayUtc: string): { globalUsd: number; appUsd: number } {
    let globalUsd = 0;
    let appUsd = 0;
    for (const entry of this.pendingSpend.values()) {
      if (entry.dayUtc !== dayUtc) continue;
      globalUsd += entry.amountUsd;
      if (entry.tabId === tabId) appUsd += entry.amountUsd;
    }
    return { globalUsd, appUsd };
  }

  activeForTab(tabId: string): ActiveAiRunInfo | null {
    const slot = this.activeRuns.get(tabId);
    if (!slot) return null;
    return {
      tabId: slot.tabId,
      runId: slot.runId,
      channel: slot.channel,
      windowId: slot.windowId,
      causeId: slot.causeId,
      actor: slot.actor,
    };
  }

  /**
   * Synchronously reserves the single per-app live run slot before any `await`
   * so concurrent calls across main and floating windows cannot race.
   */
  reserveSlot(
    tabId: string,
    channel: string,
    windowId: string,
    runId: string,
  ): { ok: true; slot: ActiveAiRunSlot } | { ok: false; error: string } {
    const nowMs = this.now();
    const key = earlyAbortKey(tabId, channel, runId);
    const earlyExpiresAt = this.earlyAborts.get(key);
    if (earlyExpiresAt !== undefined) {
      this.earlyAborts.delete(key);
      if (earlyExpiresAt > nowMs) {
        const abortController = new AbortController();
        abortController.abort();
        const slot: ActiveAiRunSlot = {
          token: Symbol("ai-run-early-abort"),
          tabId,
          channel,
          windowId,
          runId,
          causeId: `ai-${randomUUID().slice(0, 12)}`,
          actor: "app",
          abortController,
          abortReason: `Cancelled by caller (${INTERRUPTED_DETAIL}).`,
          abortStatus: "error",
        };
        return { ok: true, slot };
      }
    }
    if (this.activeRuns.has(tabId)) {
      return {
        ok: false,
        error:
          "An AI run is already in progress for this app. Wait for it to finish or abort it first.",
      };
    }
    const slot: ActiveAiRunSlot = {
      token: Symbol("ai-run"),
      tabId,
      channel,
      windowId,
      runId,
      causeId: `ai-${randomUUID().slice(0, 12)}`,
      actor: "app",
      abortController: new AbortController(),
      abortReason: null,
      abortStatus: "error",
    };
    this.activeRuns.set(tabId, slot);
    return { ok: true, slot };
  }

  releaseSlot(tabId: string, token: symbol): void {
    const current = this.activeRuns.get(tabId);
    if (current && current.token === token) {
      this.activeRuns.delete(tabId);
    }
  }

  abortRun(tabId: string, channel: string, runId: string): boolean {
    const slot = this.activeRuns.get(tabId);
    if (slot && slot.channel === channel && slot.runId === runId) {
      this.activeRuns.delete(tabId);
      if (!slot.abortController.signal.aborted) {
        slot.abortReason = `Cancelled by caller (${INTERRUPTED_DETAIL}).`;
        slot.abortStatus = "error";
        slot.abortController.abort();
      }
      return true;
    }
    const nowMs = this.now();
    const key = earlyAbortKey(tabId, channel, runId);
    this.earlyAborts.delete(key);
    this.pruneEarlyAborts(nowMs);
    this.earlyAborts.set(key, nowMs + EARLY_ABORT_TTL_MS);
    return true;
  }

  abortForFrame(tabId: string, channel: string, windowId?: string): boolean {
    const prefix = `${tabId}\0${channel}\0`;
    for (const key of this.earlyAborts.keys()) {
      if (key.startsWith(prefix)) this.earlyAborts.delete(key);
    }
    const slot = this.activeRuns.get(tabId);
    if (!slot) return false;
    if (slot.channel !== channel && (windowId === undefined || slot.windowId !== windowId)) {
      return false;
    }
    this.activeRuns.delete(tabId);
    if (!slot.abortController.signal.aborted) {
      slot.abortReason = `Frame reloaded or closed (${INTERRUPTED_DETAIL}).`;
      slot.abortStatus = "error";
      slot.abortController.abort();
    }
    return true;
  }

  clearWebSearchCacheForTab(tabId: string): void {
    this.webSearchCache.clearTab(tabId);
  }

  clearAllWebSearchCache(): void {
    this.webSearchCache.clearAll();
  }

  abortForTab(
    tabId: string,
    reason = `App closed or capability revoked (${INTERRUPTED_DETAIL}).`,
    status: CapabilityLogStatus = "error",
  ): boolean {
    const prefix = `${tabId}\0`;
    for (const key of this.earlyAborts.keys()) {
      if (key.startsWith(prefix)) this.earlyAborts.delete(key);
    }
    const slot = this.activeRuns.get(tabId);
    if (!slot) return false;
    this.activeRuns.delete(tabId);
    if (!slot.abortController.signal.aborted) {
      slot.abortReason = reason;
      slot.abortStatus = status;
      slot.abortController.abort();
    }
    return true;
  }

  abortAll(
    reason = `App AI models turned off (${INTERRUPTED_DETAIL}).`,
    status: CapabilityLogStatus = "denied",
  ): void {
    this.webSearchCache.clearAll();
    const slots = [...this.activeRuns.values()];
    this.activeRuns.clear();
    for (const slot of slots) {
      if (!slot.abortController.signal.aborted) {
        slot.abortReason = reason;
        slot.abortStatus = status;
        slot.abortController.abort();
      }
    }
  }

  async execute(input: {
    readonly slot: ActiveAiRunSlot;
    readonly method: string;
    readonly rawArgs: unknown;
    readonly tabHidden: boolean;
  }): Promise<InvokeAppCapabilityResult> {
    const { slot } = input;
    const startedAt = this.now();
    const { tabId, channel, windowId, causeId } = slot;

    const emit = (event: AppAiStreamEvent) => {
      try {
        this.deps.sendStreamEvent({ tabId, channel, runId: slot.runId, event });
      } catch {
        // Ignore IPC errors if the window is already gone.
      }
    };

    const failRun = async ({
      error,
      code,
      denied = false,
      status = denied ? "denied" : "error",
      role,
      model,
      steps = 0,
      promptTokens = 0,
      completionTokens = 0,
      costUsd = 0,
      toolCalls = [],
      method = input.method === "complete" ? "complete" : "run",
    }: {
      error: string;
      code?: string;
      denied?: boolean;
      status?: CapabilityLogStatus;
      role?: AiModelRole;
      model?: string;
      steps?: number;
      promptTokens?: number;
      completionTokens?: number;
      costUsd?: number;
      toolCalls?: readonly AppAiToolCallSummary[];
      method?: string;
    }): Promise<InvokeAppCapabilityResult> => {
      emit({ type: "error", runId: slot.runId, error, ...(code ? { code } : {}) });
      await this.deps
        .recordLog({
          tabId,
          actor: slot.actor,
          capability: "ai",
          method,
          args: {
            ...(role ? { role } : {}),
            ...(model ? { model } : {}),
            steps,
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
            costUsd,
            toolCallCount: toolCalls.length,
            toolCalls: toolCalls.slice(0, 16).map((tc) => ({
              step: tc.step,
              tool: tc.tool,
              ok: tc.ok,
              durationMs: tc.durationMs,
            })),
          },
          durationMs: Math.max(0, this.now() - startedAt),
          status,
          detail: error,
          causeId,
        })
        .catch(() => {});
      return {
        ok: false,
        ...(denied ? { denied: true } : {}),
        ...(code ? { code } : {}),
        error,
      };
    };

    if (slot.abortController.signal.aborted) {
      return failRun({
        error: slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
        code: "aborted",
        status: slot.abortStatus,
        method: input.method === "complete" ? "complete" : "run",
      });
    }

    // Validate method and input bounds before any external call.
    const parsedInput = parseAiRunInput(input.method, input.rawArgs, slot.runId);
    if (!parsedInput.ok) {
      return failRun({ error: parsedInput.error, code: "invalid" });
    }
    const req = parsedInput.value;

    // Enforce active-tab-only rule so background or restored tabs cannot spend.
    if (input.tabHidden || !this.deps.isActiveTab(tabId)) {
      return failRun({
        error: "AI runs can only start while this app tab is active.",
        code: "inactive-tab",
        denied: true,
        role: req.role,
        method: req.method,
      });
    }

    // Enforce global setting and per-app `ai` capability grant.
    const settings = this.deps.readSettings();
    if (!settings.appModelsEnabled) {
      return failRun({
        error: "App AI models are turned off in Scope Settings.",
        code: "disabled",
        denied: true,
        role: req.role,
        method: req.method,
      });
    }

    const grantsSnapshot = await this.deps.artifacts.appCapabilities.readGrants(tabId);
    if (slot.abortController.signal.aborted) {
      return failRun({
        error: slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
        code: "aborted",
        status: slot.abortStatus,
        role: req.role,
        method: req.method,
      });
    }
    if (!grantsSnapshot.grants.ai.enabled) {
      return failRun({
        error: 'Capability "ai" is turned off for this app.',
        code: "denied",
        denied: true,
        role: req.role,
        method: req.method,
      });
    }

    const appAiConfig = readAppAiCapabilityConfig(grantsSnapshot.grants.ai.config);
    const model = resolveModelForRole(req.role, settings.appModelRoles, appAiConfig);
    slot.actor = toModelActor(model);

    // Validate and assemble requested tools before checking or sending any OpenRouter request.
    const vfsTools = buildAppVfsAgentTools({
      artifacts: this.deps.artifacts,
      tabId,
      harness: "ai",
      actor: slot.actor,
      getTurnId: () => causeId,
    });
    const vfsToolMap = new Map(vfsTools.map((tool) => [tool.name, tool]));

    const githubTools = buildAppGitHubWorkspaceAgentTools({
      artifacts: this.deps.artifacts,
      tabId,
      harness: "ai",
      actor: slot.actor,
      getTurnId: () => causeId,
    });
    const githubToolMap = new Map(githubTools.map((tool) => [tool.name, tool]));

    const windowTools = this.deps.listWindowWebMcpTools(tabId, windowId);
    const webMcpMap = new Map((windowTools?.tools ?? []).map((tool) => [tool.name, tool]));

    const activeTools = new Map<string, ResolvedToolExecutor>();
    for (const toolName of req.tools) {
      const vfsTool = vfsToolMap.get(toolName);
      if (vfsTool) {
        if (!grantsSnapshot.grants.vfs.enabled) {
          return failRun({
            error: `Tool "${toolName}" requires the "vfs" capability to be enabled for this app.`,
            code: "tool-denied",
            denied: true,
            role: req.role,
            model,
            method: req.method,
          });
        }
        activeTools.set(toolName, {
          definition: {
            type: "function",
            function: {
              name: vfsTool.name,
              description: vfsTool.description,
              parameters: zodFieldsToJsonSchema(vfsTool.input),
            },
          },
          execute: async (args, signal) => {
            if (this.deps.checkVfsAccess) {
              const vfsBlocked = await this.deps.checkVfsAccess(tabId);
              if (vfsBlocked) {
                await this.deps.artifacts.appCapabilities
                  .recordLog({
                    tabId,
                    actor: slot.actor,
                    capability: "vfs",
                    method: vfsTool.name,
                    args: typeof args.path === "string" ? { path: args.path } : {},
                    durationMs: 0,
                    status: "denied",
                    detail: vfsBlocked,
                    causeId,
                  })
                  .catch(() => {});
                return { ok: false, text: vfsBlocked };
              }
            }
            return withTimeout(
              vfsTool.call(args),
              this.toolTimeoutMs,
              signal,
              `Tool "${toolName}" timed out after ${Math.round(this.toolTimeoutMs / 1000)} seconds.`,
            );
          },
        });
        continue;
      }

      const githubTool = githubToolMap.get(toolName);
      if (githubTool) {
        if (!grantsSnapshot.grants["github-workspace"].enabled) {
          return failRun({
            error: `Tool "${toolName}" requires the "github-workspace" capability to be enabled for this app.`,
            code: "tool-denied",
            denied: true,
            role: req.role,
            model,
            method: req.method,
          });
        }
        activeTools.set(toolName, {
          definition: {
            type: "function",
            function: {
              name: githubTool.name,
              description: githubTool.description,
              parameters: zodFieldsToJsonSchema(githubTool.input),
            },
          },
          execute: (args, signal) =>
            withTimeout(
              githubTool.call(args),
              this.toolTimeoutMs,
              signal,
              `Tool "${toolName}" timed out after ${Math.round(this.toolTimeoutMs / 1000)} seconds.`,
            ),
        });
        continue;
      }

      if (toolName === WEB_SEARCH_TOOL_NAME) {
        if (!grantsSnapshot.grants["web-search"].enabled) {
          return failRun({
            error:
              'Tool "web_search" requires the "web-search" capability to be enabled for this app.',
            code: "tool-denied",
            denied: true,
            role: req.role,
            model,
            method: req.method,
          });
        }
        activeTools.set(toolName, {
          definition: WEB_SEARCH_TOOL_DEFINITION,
          execute: (args, signal) => runWebSearchTool(args, signal),
        });
        continue;
      }

      const webMcpTool = webMcpMap.get(toolName);
      if (webMcpTool) {
        activeTools.set(toolName, {
          definition: {
            type: "function",
            function: {
              name: webMcpTool.name,
              description: webMcpTool.description || `Invoke ${webMcpTool.name} on the app frame.`,
              parameters: webMcpTool.inputSchema as Record<string, unknown>,
            },
          },
          execute: async (args, signal) => {
            try {
              let driveInput: Omit<LiveDriveExecuteInput, "availableScreens">;
              if (toolName === "ui_snapshot") {
                driveInput = {
                  tabId,
                  actor: slot.actor,
                  action: "snapshot",
                  windowId,
                  causeId,
                  signal,
                };
              } else if (toolName === "ui_query") {
                driveInput = {
                  tabId,
                  actor: slot.actor,
                  action: "query",
                  windowId,
                  query: args,
                  causeId,
                  signal,
                };
              } else if (toolName === "ui_act") {
                const steps = Array.isArray(args.steps) ? args.steps : [];
                driveInput = {
                  tabId,
                  actor: slot.actor,
                  action: "act",
                  windowId,
                  steps,
                  causeId,
                  signal,
                };
              } else if (toolName === "ui_navigate") {
                const screen = typeof args.screen === "string" ? args.screen : "";
                driveInput = {
                  tabId,
                  actor: slot.actor,
                  action: "navigate",
                  windowId,
                  screen,
                  causeId,
                  signal,
                };
              } else {
                driveInput = {
                  tabId,
                  actor: slot.actor,
                  action: "call_tool",
                  windowId,
                  tool: toolName,
                  args,
                  causeId,
                  signal,
                };
              }
              const res = await this.deps.executeWebMcpTool(driveInput);
              return { ok: true, text: capToolResultText(res.result) };
            } catch (error) {
              if (error instanceof LiveDriveError) {
                return { ok: false, text: error.message };
              }
              return {
                ok: false,
                text: error instanceof Error ? error.message : String(error),
              };
            }
          },
        });
        continue;
      }

      return failRun({
        error: `Unknown or unavailable tool "${toolName}".`,
        code: "unknown-tool",
        role: req.role,
        model,
        method: req.method,
      });
    }

    // Retrieve shared OpenRouter API key in main so it never leaves the main process.
    const apiKey = await this.deps.getApiKey();
    if (slot.abortController.signal.aborted) {
      return failRun({
        error: slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
        code: "aborted",
        status: slot.abortStatus,
        role: req.role,
        model,
        method: req.method,
      });
    }
    if (!apiKey) {
      return failRun({
        error: "No OpenRouter API key is saved in Scope Settings.",
        code: "no-api-key",
        role: req.role,
        model,
        method: req.method,
      });
    }

    const toolDefinitions = [...activeTools.values()].map((entry) => entry.definition);
    const conversation: OpenRouterMessage[] = [
      ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
      ...req.messages.map((msg) => ({ role: msg.role, content: msg.content })),
    ];

    let stepsRun = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let runSpentUsd = 0;
    let finalText = "";
    const toolCalls: AppAiToolCallSummary[] = [];
    let lastCallSignature: string | null = null;
    let consecutiveIdentical = 0;

    let activeStep: {
      readonly spendToken: symbol;
      readonly dayUtc: string;
      readonly runCapUsd: number;
      generationId: string | null;
      promptTokens: number;
      completionTokens: number;
      settled: boolean;
    } | null = null;

    const settleActiveStep = async (alreadyLookedUp: boolean): Promise<void> => {
      const stepState = activeStep;
      if (!stepState || stepState.settled) return;
      stepState.settled = true;
      try {
        let settledCost: number | null = null;
        if (!alreadyLookedUp && stepState.generationId) {
          settledCost = await this.openRouter
            .lookupGenerationCost({
              apiKey,
              generationId: stepState.generationId,
            })
            .catch(() => null);
        }
        if (settledCost === null) {
          settledCost = roundUsd(stepState.runCapUsd - runSpentUsd);
        }
        runSpentUsd = roundUsd(runSpentUsd + settledCost);
        await this.deps
          .recordSpend({
            dayUtc: stepState.dayUtc,
            tabId,
            runId: slot.runId,
            model,
            generationId: stepState.generationId,
            costUsd: settledCost,
            promptTokens: stepState.promptTokens,
            completionTokens: stepState.completionTokens,
            createdAt: this.now(),
          })
          .catch(() => {});
      } finally {
        this.pendingSpend.delete(stepState.spendToken);
        if (activeStep === stepState) activeStep = null;
      }
    };

    const runWebSearchTool = async (
      args: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<{ ok: boolean; text: string }> => {
      const searchStarted = this.now();
      const recordSearchLog = (entry: {
        method: "search" | "page" | "detail";
        args: Record<string, unknown>;
        status: CapabilityLogStatus;
        detail?: string | null;
      }) =>
        this.deps.artifacts.appCapabilities
          .recordLog({
            tabId,
            actor: slot.actor,
            capability: "web-search",
            method: entry.method,
            args: entry.args,
            durationMs: Math.max(0, this.now() - searchStarted),
            status: entry.status,
            detail: entry.detail ?? null,
            causeId,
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
      const currentSettings = this.deps.readSettings();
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
      const currentGrants = (await this.deps.artifacts.appCapabilities.readGrants(tabId)).grants;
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
        const cached = this.webSearchCache.get(tabId, parsed.value.searchId, this.now());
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
        const cached = this.webSearchCache.get(tabId, parsed.value.searchId, this.now());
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
      const searchModel = resolveModelForRole(
        "fast",
        currentSettings.appModelRoles,
        readAppAiCapabilityConfig(currentGrants.ai.config),
      );
      const stepNow = this.now();
      const dayUtc = utcDayKey(stepNow);
      const caps = effectiveSpendCaps(
        currentSettings.appModelsDailyCapUsd,
        readAppAiCapabilityConfig(currentGrants.ai.config),
      );
      const dailyPersisted = await this.deps.readDailySpend(tabId, dayUtc);
      const pending = this.reservedSpendFor(tabId, dayUtc);
      const daily = {
        globalUsd: dailyPersisted.globalUsd + pending.globalUsd,
        appUsd: dailyPersisted.appUsd + pending.appUsd,
      };
      const epsilon = 1e-12;
      if (caps.runCapUsd - runSpentUsd <= epsilon) {
        const detail = `Per-run spend cap (${formatUsd(caps.runCapUsd)}) reached.`;
        await recordSearchLog({
          method: "search",
          args: { mode: "search", query: parsed.value.query, model: searchModel, costUsd: 0 },
          status: "denied",
          detail,
        });
        throw new FatalRunError(detail, "spend-cap", true);
      }
      if (caps.appDailyCapUsd - daily.appUsd <= epsilon) {
        const detail = `Per-app daily spend cap (${formatUsd(caps.appDailyCapUsd)}) reached.`;
        await recordSearchLog({
          method: "search",
          args: { mode: "search", query: parsed.value.query, model: searchModel, costUsd: 0 },
          status: "denied",
          detail,
        });
        throw new FatalRunError(detail, "spend-cap", true);
      }
      if (caps.globalDailyCapUsd - daily.globalUsd <= epsilon) {
        const detail = `Global daily spend cap (${formatUsd(caps.globalDailyCapUsd)}) reached.`;
        await recordSearchLog({
          method: "search",
          args: { mode: "search", query: parsed.value.query, model: searchModel, costUsd: 0 },
          status: "denied",
          detail,
        });
        throw new FatalRunError(detail, "spend-cap", true);
      }
      if (signal.aborted) {
        throw new Error("Aborted");
      }

      const remainingRunBudget = roundUsd(caps.runCapUsd - runSpentUsd);
      const spendToken = Symbol("web-search-spend");
      this.pendingSpend.set(spendToken, {
        tabId,
        dayUtc,
        amountUsd: remainingRunBudget,
      });

      let searchGenId: string | null = null;
      let searchPromptTokens = 0;
      let searchCompletionTokens = 0;
      let settled = false;

      const settleSearchFallback = async (alreadyLookedUp: boolean): Promise<number> => {
        if (settled) return 0;
        settled = true;
        try {
          let settledCost: number | null = null;
          if (!alreadyLookedUp && searchGenId) {
            settledCost = await this.openRouter
              .lookupGenerationCost({ apiKey, generationId: searchGenId })
              .catch(() => null);
          }
          if (settledCost === null) {
            settledCost = roundUsd(caps.runCapUsd - runSpentUsd);
          }
          runSpentUsd = roundUsd(runSpentUsd + settledCost);
          await this.deps
            .recordSpend({
              dayUtc,
              tabId,
              runId: slot.runId,
              model: searchModel,
              generationId: searchGenId,
              costUsd: settledCost,
              promptTokens: searchPromptTokens,
              completionTokens: searchCompletionTokens,
              createdAt: this.now(),
            })
            .catch(() => {});
          return settledCost;
        } finally {
          this.pendingSpend.delete(spendToken);
        }
      };

      const timeoutSignal = AbortSignal.timeout(this.toolTimeoutMs);
      const searchSignal = AbortSignal.any([signal, timeoutSignal]);

      try {
        const searchResponse = await this.openRouter.runWebSearch({
          apiKey,
          model: searchModel,
          query: parsed.value.query,
          maxResults: parsed.value.maxResults,
          signal: searchSignal,
          onGenerationId: (id) => {
            searchGenId = id;
          },
        });
        searchGenId = searchResponse.generationId ?? searchGenId;
        searchPromptTokens = searchResponse.promptTokens;
        searchCompletionTokens = searchResponse.completionTokens;
        totalPromptTokens += searchResponse.promptTokens;
        totalCompletionTokens += searchResponse.completionTokens;

        if (searchResponse.costUsd === null) {
          const chargedUsd = await settleSearchFallback(Boolean(searchResponse.generationId));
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

        settled = true;
        const billedUsd = roundUsd(searchResponse.costUsd);
        runSpentUsd = roundUsd(runSpentUsd + billedUsd);
        try {
          await this.deps.recordSpend({
            dayUtc,
            tabId,
            runId: slot.runId,
            model: searchModel,
            generationId: searchResponse.generationId,
            costUsd: billedUsd,
            promptTokens: searchResponse.promptTokens,
            completionTokens: searchResponse.completionTokens,
            createdAt: this.now(),
          });
        } catch (spendFailure) {
          const detail =
            spendFailure instanceof Error ? spendFailure.message : String(spendFailure);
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
        } finally {
          this.pendingSpend.delete(spendToken);
        }

        if (signal.aborted) {
          throw new Error("Aborted");
        }
        const postSearchGrants = (await this.deps.artifacts.appCapabilities.readGrants(tabId))
          .grants;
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
          nowMs: this.now(),
        });
        this.webSearchCache.put(tabId, cached, this.now());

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
        let settledCost = 0;
        if (!settled) {
          if (
            failure instanceof OpenRouterHttpError &&
            failure.status >= 400 &&
            failure.status < 500 &&
            !failure.generationId &&
            !searchGenId
          ) {
            settled = true;
            this.pendingSpend.delete(spendToken);
          } else {
            settledCost = await settleSearchFallback(false);
          }
        }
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
            detail: slot.abortReason ?? `web_search aborted (${INTERRUPTED_DETAIL}).`,
          });
          throw new Error("Aborted");
        }
        const detail = timeoutSignal.aborted
          ? `Tool "web_search" timed out after ${Math.round(this.toolTimeoutMs / 1000)} seconds.`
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
        this.pendingSpend.delete(spendToken);
      }
    };

    emit({ type: "start", runId: slot.runId, causeId, model, role: req.role });

    try {
      for (let step = 1; step <= req.maxSteps; step++) {
        if (slot.abortController.signal.aborted) {
          return failRun({
            error: slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
            code: "aborted",
            status: slot.abortStatus,
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }

        // Re-check global switch and per-app grant before every step.
        const currentSettings = this.deps.readSettings();
        if (!currentSettings.appModelsEnabled) {
          return failRun({
            error: `App AI models turned off (${INTERRUPTED_DETAIL}).`,
            code: "disabled",
            denied: true,
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }
        const currentGrant = (await this.deps.artifacts.appCapabilities.readGrants(tabId)).grants
          .ai;
        if (!currentGrant.enabled) {
          return failRun({
            error: `Capability "ai" was revoked (${INTERRUPTED_DETAIL}).`,
            code: "denied",
            denied: true,
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }

        // Enforce per-run, per-app daily, and global daily spend caps (smallest wins).
        const stepNow = this.now();
        const dayUtc = utcDayKey(stepNow);
        const caps = effectiveSpendCaps(
          currentSettings.appModelsDailyCapUsd,
          readAppAiCapabilityConfig(currentGrant.config),
        );
        const dailyPersisted = await this.deps.readDailySpend(tabId, dayUtc);
        const pending = this.reservedSpendFor(tabId, dayUtc);
        const daily = {
          globalUsd: dailyPersisted.globalUsd + pending.globalUsd,
          appUsd: dailyPersisted.appUsd + pending.appUsd,
        };
        const epsilon = 1e-12;
        if (caps.runCapUsd - runSpentUsd <= epsilon) {
          return failRun({
            error: `Per-run spend cap (${formatUsd(caps.runCapUsd)}) reached.`,
            code: "spend-cap",
            denied: true,
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }
        if (caps.appDailyCapUsd - daily.appUsd <= epsilon) {
          return failRun({
            error: `Per-app daily spend cap (${formatUsd(caps.appDailyCapUsd)}) reached.`,
            code: "spend-cap",
            denied: true,
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }
        if (caps.globalDailyCapUsd - daily.globalUsd <= epsilon) {
          return failRun({
            error: `Global daily spend cap (${formatUsd(caps.globalDailyCapUsd)}) reached.`,
            code: "spend-cap",
            denied: true,
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }

        if (slot.abortController.signal.aborted) {
          return failRun({
            error: slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
            code: "aborted",
            status: slot.abortStatus,
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }

        const remainingRunBudget = roundUsd(caps.runCapUsd - runSpentUsd);
        const spendToken = Symbol("ai-step-spend");
        this.pendingSpend.set(spendToken, {
          tabId,
          dayUtc,
          amountUsd: remainingRunBudget,
        });
        activeStep = {
          spendToken,
          dayUtc,
          runCapUsd: caps.runCapUsd,
          generationId: null,
          promptTokens: 0,
          completionTokens: 0,
          settled: false,
        };

        stepsRun = step;
        const stepResponse = await this.openRouter.streamStep({
          apiKey,
          model,
          messages: conversation,
          ...(toolDefinitions.length > 0 ? { tools: toolDefinitions } : {}),
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
          signal: slot.abortController.signal,
          onGenerationId: (generationId) => {
            if (activeStep) activeStep.generationId = generationId;
          },
          onDelta: (delta) => {
            emit({ type: "delta", runId: slot.runId, step, text: delta });
          },
        });

        totalPromptTokens += stepResponse.promptTokens;
        totalCompletionTokens += stepResponse.completionTokens;
        if (activeStep) {
          activeStep.generationId = stepResponse.generationId ?? activeStep.generationId;
          activeStep.promptTokens = stepResponse.promptTokens;
          activeStep.completionTokens = stepResponse.completionTokens;
        }

        if (stepResponse.costUsd === null) {
          await settleActiveStep(Boolean(stepResponse.generationId));
          return failRun({
            error:
              "Could not determine OpenRouter cost for this step; run stopped to protect spend caps.",
            code: "cost-unknown",
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }

        const stepState = activeStep;
        if (stepState) stepState.settled = true;
        runSpentUsd = roundUsd(runSpentUsd + stepResponse.costUsd);
        try {
          await this.deps.recordSpend({
            dayUtc,
            tabId,
            runId: slot.runId,
            model,
            generationId: stepResponse.generationId,
            costUsd: stepResponse.costUsd,
            promptTokens: stepResponse.promptTokens,
            completionTokens: stepResponse.completionTokens,
            createdAt: this.now(),
          });
        } finally {
          if (stepState) {
            this.pendingSpend.delete(stepState.spendToken);
            if (activeStep === stepState) activeStep = null;
          }
        }

        if (stepResponse.text.length > 0) {
          finalText = stepResponse.text;
        }

        if (stepResponse.toolCalls.length === 0) {
          const result: AppAiRunResult = {
            runId: slot.runId,
            causeId,
            role: req.role,
            model,
            text: finalText,
            steps: stepsRun,
            usage: {
              promptTokens: totalPromptTokens,
              completionTokens: totalCompletionTokens,
              totalTokens: totalPromptTokens + totalCompletionTokens,
              costUsd: roundUsd(runSpentUsd),
            },
            toolCalls,
          };
          emit({ type: "done", runId: slot.runId, result });
          await this.deps
            .recordLog({
              tabId,
              actor: slot.actor,
              capability: "ai",
              method: req.method,
              args: {
                role: req.role,
                model,
                steps: result.steps,
                promptTokens: result.usage.promptTokens,
                completionTokens: result.usage.completionTokens,
                totalTokens: result.usage.totalTokens,
                costUsd: result.usage.costUsd,
                toolCallCount: toolCalls.length,
                toolCalls: toolCalls.slice(0, 16).map((tc) => ({
                  step: tc.step,
                  tool: tc.tool,
                  ok: tc.ok,
                  durationMs: tc.durationMs,
                })),
              },
              durationMs: Math.max(0, this.now() - startedAt),
              status: "ok",
              causeId,
            })
            .catch(() => {});
          return { ok: true, result };
        }

        if (stepResponse.toolCalls.length > MAX_AI_TOOL_CALLS_PER_STEP) {
          return failRun({
            error: `Model requested ${stepResponse.toolCalls.length} tool calls in one step (max ${MAX_AI_TOOL_CALLS_PER_STEP}).`,
            code: "too-many-tool-calls",
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }

        if (step >= req.maxSteps) {
          return failRun({
            error: `AI run reached the step limit (${req.maxSteps}).`,
            code: "max-steps",
            role: req.role,
            model,
            steps: stepsRun,
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            costUsd: runSpentUsd,
            toolCalls,
            method: req.method,
          });
        }

        conversation.push({
          role: "assistant",
          content: stepResponse.text.length > 0 ? stepResponse.text : null,
          tool_calls: stepResponse.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name, arguments: tc.argumentsText },
          })),
        });

        for (const call of stepResponse.toolCalls) {
          if (slot.abortController.signal.aborted) {
            return failRun({
              error: slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
              code: "aborted",
              status: slot.abortStatus,
              role: req.role,
              model,
              steps: stepsRun,
              promptTokens: totalPromptTokens,
              completionTokens: totalCompletionTokens,
              costUsd: runSpentUsd,
              toolCalls,
              method: req.method,
            });
          }

          let parsedArgs: Record<string, unknown> = {};
          let parseError: string | null = null;
          try {
            const decoded = JSON.parse(call.argumentsText || "{}") as unknown;
            if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
              parsedArgs = decoded as Record<string, unknown>;
            } else {
              parseError = "Tool arguments must be a JSON object.";
            }
          } catch {
            parseError = "Tool arguments were not valid JSON.";
          }

          const signature = `${call.name}:${parseError ? call.argumentsText : canonicalJson(parsedArgs)}`;
          if (signature === lastCallSignature) {
            consecutiveIdentical += 1;
          } else {
            lastCallSignature = signature;
            consecutiveIdentical = 1;
          }
          if (consecutiveIdentical >= MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS) {
            return failRun({
              error: `Stopped AI run after ${MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS} consecutive identical tool calls (${call.name}).`,
              code: "loop-detected",
              role: req.role,
              model,
              steps: stepsRun,
              promptTokens: totalPromptTokens,
              completionTokens: totalCompletionTokens,
              costUsd: runSpentUsd,
              toolCalls,
              method: req.method,
            });
          }

          emit({
            type: "tool_call",
            runId: slot.runId,
            step,
            callId: call.id,
            tool: call.name,
            args: parsedArgs,
          });

          const toolStarted = this.now();
          let toolOk = false;
          let toolContent = "";
          let toolError: string | undefined;

          if (parseError) {
            toolContent = capToolResultText({ ok: false, error: parseError });
            toolError = parseError;
          } else {
            const executor = activeTools.get(call.name);
            if (!executor) {
              toolError = `Tool "${call.name}" is not available for this run.`;
              toolContent = capToolResultText({ ok: false, error: toolError });
            } else {
              try {
                const answer = await executor.execute(parsedArgs, slot.abortController.signal);
                toolOk = answer.ok;
                toolContent = capToolResultText(answer.text);
                if (!answer.ok) toolError = answer.text.slice(0, 300);
              } catch (failure) {
                if (failure instanceof FatalRunError) {
                  return failRun({
                    error: failure.message,
                    code: failure.code,
                    denied: failure.denied,
                    role: req.role,
                    model,
                    steps: stepsRun,
                    promptTokens: totalPromptTokens,
                    completionTokens: totalCompletionTokens,
                    costUsd: runSpentUsd,
                    toolCalls,
                    method: req.method,
                  });
                }
                if (slot.abortController.signal.aborted) {
                  return failRun({
                    error: slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
                    code: "aborted",
                    status: slot.abortStatus,
                    role: req.role,
                    model,
                    steps: stepsRun,
                    promptTokens: totalPromptTokens,
                    completionTokens: totalCompletionTokens,
                    costUsd: runSpentUsd,
                    toolCalls,
                    method: req.method,
                  });
                }
                toolError = failure instanceof Error ? failure.message : String(failure);
                toolContent = capToolResultText({ ok: false, error: toolError });
              }
            }
          }

          const durationMs = Math.max(0, this.now() - toolStarted);
          toolCalls.push({
            step,
            callId: call.id,
            tool: call.name,
            ok: toolOk,
            durationMs,
            ...(toolError ? { error: toolError } : {}),
          });

          emit({
            type: "tool_result",
            runId: slot.runId,
            step,
            callId: call.id,
            tool: call.name,
            ok: toolOk,
            ...(toolOk
              ? { preview: toolContent.slice(0, 200) }
              : { error: toolError ?? "Tool call failed." }),
          });

          conversation.push({
            role: "tool",
            tool_call_id: call.id,
            content: toolContent,
          });
        }
      }

      return failRun({
        error: `AI run reached the step limit (${req.maxSteps}).`,
        code: "max-steps",
        role: req.role,
        model,
        steps: stepsRun,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        costUsd: runSpentUsd,
        toolCalls,
        method: req.method,
      });
    } catch (failure) {
      if (activeStep && !activeStep.settled) {
        if (
          failure instanceof OpenRouterHttpError &&
          failure.status >= 400 &&
          failure.status < 500 &&
          !failure.generationId &&
          !activeStep.generationId
        ) {
          activeStep.settled = true;
          this.pendingSpend.delete(activeStep.spendToken);
          activeStep = null;
        } else {
          await settleActiveStep(false);
        }
      }
      if (slot.abortController.signal.aborted) {
        return failRun({
          error: slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
          code: "aborted",
          status: slot.abortStatus,
          role: req.role,
          model,
          steps: stepsRun,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          costUsd: runSpentUsd,
          toolCalls,
          method: req.method,
        });
      }
      const message = failure instanceof Error ? failure.message : String(failure);
      return failRun({
        error: message,
        code: "provider-error",
        role: req.role,
        model,
        steps: stepsRun,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        costUsd: runSpentUsd,
        toolCalls,
        method: req.method,
      });
    } finally {
      if (activeStep) {
        this.pendingSpend.delete(activeStep.spendToken);
        activeStep = null;
      }
    }
  }
}
