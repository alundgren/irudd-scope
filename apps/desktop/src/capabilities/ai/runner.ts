import { randomUUID } from "node:crypto";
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
import type { LiveDriveExecuteInput, LiveDriveExecuteResult } from "../live-drive.ts";
import { utf8Bytes } from "../text-bounds.ts";
import type { VfsAuthor } from "../vfs/types.ts";
import {
  AI_MODEL_ROLES,
  AI_TOOL_TIMEOUT_MS,
  DEFAULT_AI_MAX_STEPS,
  MAX_AI_INPUT_BYTES,
  MAX_AI_MESSAGES,
  MAX_AI_STEPS,
  MAX_AI_SYSTEM_BYTES,
  MAX_AI_TOOL_CALLS_PER_STEP,
  MAX_AI_TOOLS,
  readAppAiCapabilityConfig,
  resolveModelForRole,
  toModelActor,
  type AiModelRole,
} from "./config.ts";
import {
  createOpenRouterAiClient,
  type OpenRouterAiClient,
  type OpenRouterMessage,
} from "./openrouter.ts";
import {
  AiSpendTracker,
  INTERRUPTED_DETAIL,
  roundUsd,
  type ActiveSpendReservation,
  type SpendRecordEntry,
} from "./spend.ts";
import {
  assembleAiRunTools,
  capToolResultText,
  executeAiToolCall,
  IdenticalCallBreaker,
  parseToolCallArguments,
  type AppVfsToolCaller,
} from "./tool-dispatch.ts";
import { WebSearchCache } from "./web-search.ts";
import { runWebSearchTool } from "./web-search-tool.ts";

export { capToolResultText, INTERRUPTED_DETAIL };

const EARLY_ABORT_TTL_MS = 60_000;
const MAX_EARLY_ABORTS = 256;

function earlyAbortKey(tabId: string, channel: string, runId: string): string {
  return `${tabId}\0${channel}\0${runId}`;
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
  readonly recordSpend: (entry: SpendRecordEntry) => Promise<void>;
  readonly isActiveTab: (tabId: string) => boolean;
  readonly callAppVfsTool?: AppVfsToolCaller;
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

export class AppAiRunner {
  private readonly activeRuns = new Map<string, ActiveAiRunSlot>();
  private readonly earlyAborts = new Map<string, number>();
  private readonly webSearchCache = new WebSearchCache();
  private readonly openRouter: OpenRouterAiClient;
  private readonly spend: AiSpendTracker;
  private readonly now: () => number;
  private readonly toolTimeoutMs: number;

  constructor(private readonly deps: AiRunnerDeps) {
    this.openRouter = deps.openRouter ?? createOpenRouterAiClient();
    this.now = deps.now ?? (() => Date.now());
    this.toolTimeoutMs = deps.toolTimeoutMs ?? AI_TOOL_TIMEOUT_MS;
    this.spend = new AiSpendTracker({
      readDailySpend: deps.readDailySpend,
      recordSpend: deps.recordSpend,
      openRouter: this.openRouter,
      now: this.now,
    });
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

    // Retrieve shared OpenRouter API key only after upfront tool validation.
    let apiKey = "";
    let stepsRun = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let runSpentUsd = 0;
    let finalText = "";
    const toolCalls: AppAiToolCallSummary[] = [];

    const assembled = assembleAiRunTools({
      requestedTools: req.tools,
      grants: grantsSnapshot.grants,
      artifacts: this.deps.artifacts,
      tabId,
      windowId,
      actor: slot.actor,
      causeId,
      toolTimeoutMs: this.toolTimeoutMs,
      callAppVfsTool: this.deps.callAppVfsTool,
      listWindowWebMcpTools: this.deps.listWindowWebMcpTools,
      executeWebMcpTool: this.deps.executeWebMcpTool,
      runWebSearch: (args, signal) =>
        runWebSearchTool(
          {
            tabId,
            runId: slot.runId,
            causeId,
            actor: slot.actor,
            apiKey,
            getAbortReason: () => slot.abortReason,
            artifacts: this.deps.artifacts,
            readSettings: this.deps.readSettings,
            openRouter: this.openRouter,
            webSearchCache: this.webSearchCache,
            spend: this.spend,
            now: this.now,
            toolTimeoutMs: this.toolTimeoutMs,
            getRunSpentUsd: () => runSpentUsd,
            setRunSpentUsd: (nextUsd) => {
              runSpentUsd = nextUsd;
            },
            addTokens: (promptTokens, completionTokens) => {
              totalPromptTokens += promptTokens;
              totalCompletionTokens += completionTokens;
            },
          },
          args,
          signal,
        ),
    });
    if (!assembled.ok) {
      return failRun({
        error: assembled.error,
        code: assembled.code,
        denied: assembled.denied,
        role: req.role,
        model,
        method: req.method,
      });
    }

    // Retrieve shared OpenRouter API key in main so it never leaves the main process.
    const storedApiKey = await this.deps.getApiKey();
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
    if (!storedApiKey) {
      return failRun({
        error: "No OpenRouter API key is saved in Scope Settings.",
        code: "no-api-key",
        role: req.role,
        model,
        method: req.method,
      });
    }
    apiKey = storedApiKey;

    const { activeTools, definitions: toolDefinitions } = assembled;
    const conversation: OpenRouterMessage[] = [
      ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
      ...req.messages.map((msg) => ({ role: msg.role, content: msg.content })),
    ];
    const loopBreaker = new IdenticalCallBreaker();
    let activeStep: ActiveSpendReservation | null = null;

    const failStep = (
      error: string,
      code: string,
      options: { denied?: boolean; status?: CapabilityLogStatus } = {},
    ) =>
      failRun({
        error,
        code,
        ...(options.denied !== undefined ? { denied: options.denied } : {}),
        ...(options.status !== undefined ? { status: options.status } : {}),
        role: req.role,
        model,
        steps: stepsRun,
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        costUsd: runSpentUsd,
        toolCalls,
        method: req.method,
      });

    emit({ type: "start", runId: slot.runId, causeId, model, role: req.role });

    try {
      for (let step = 1; step <= req.maxSteps; step++) {
        if (slot.abortController.signal.aborted) {
          return failStep(
            slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
            "aborted",
            {
              status: slot.abortStatus,
            },
          );
        }

        // Re-check global switch and per-app grant before every step.
        const currentSettings = this.deps.readSettings();
        if (!currentSettings.appModelsEnabled) {
          return failStep(`App AI models turned off (${INTERRUPTED_DETAIL}).`, "disabled", {
            denied: true,
          });
        }
        const currentGrant = (await this.deps.artifacts.appCapabilities.readGrants(tabId)).grants
          .ai;
        if (!currentGrant.enabled) {
          return failStep(`Capability "ai" was revoked (${INTERRUPTED_DETAIL}).`, "denied", {
            denied: true,
          });
        }

        // Enforce per-run, per-app daily, and global daily spend caps (smallest wins).
        const capCheck = await this.spend.checkCaps({
          tabId,
          globalDailyCapUsd: currentSettings.appModelsDailyCapUsd,
          appAiConfig: readAppAiCapabilityConfig(currentGrant.config),
          runSpentUsd,
        });
        if (!capCheck.ok) {
          return failStep(capCheck.error, "spend-cap", { denied: true });
        }

        if (slot.abortController.signal.aborted) {
          return failStep(
            slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
            "aborted",
            {
              status: slot.abortStatus,
            },
          );
        }

        activeStep = this.spend.reserve({
          label: "ai-step-spend",
          tabId,
          runId: slot.runId,
          model,
          dayUtc: capCheck.dayUtc,
          runCapUsd: capCheck.caps.runCapUsd,
          runSpentUsd,
        });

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
          if (activeStep) {
            const stepReservation = activeStep;
            await this.spend.settleFallback({
              reservation: stepReservation,
              apiKey,
              alreadyLookedUp: Boolean(stepResponse.generationId),
              getRunSpentUsd: () => runSpentUsd,
              setRunSpentUsd: (nextUsd) => {
                runSpentUsd = nextUsd;
              },
            });
            if (activeStep === stepReservation) activeStep = null;
          }
          return failStep(
            "Could not determine OpenRouter cost for this step; run stopped to protect spend caps.",
            "cost-unknown",
          );
        }

        if (activeStep) {
          const stepReservation = activeStep;
          try {
            await this.spend.settleExact({
              reservation: stepReservation,
              costUsd: stepResponse.costUsd,
              generationId: stepResponse.generationId,
              promptTokens: stepResponse.promptTokens,
              completionTokens: stepResponse.completionTokens,
              getRunSpentUsd: () => runSpentUsd,
              setRunSpentUsd: (nextUsd) => {
                runSpentUsd = nextUsd;
              },
            });
          } finally {
            if (activeStep === stepReservation) activeStep = null;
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
          return failStep(
            `Model requested ${stepResponse.toolCalls.length} tool calls in one step (max ${MAX_AI_TOOL_CALLS_PER_STEP}).`,
            "too-many-tool-calls",
          );
        }

        if (step >= req.maxSteps) {
          return failStep(`AI run reached the step limit (${req.maxSteps}).`, "max-steps");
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
            return failStep(
              slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
              "aborted",
              { status: slot.abortStatus },
            );
          }

          const { parsedArgs, parseError } = parseToolCallArguments(call.argumentsText);
          const loopError = loopBreaker.check(
            call.name,
            parsedArgs,
            parseError,
            call.argumentsText,
          );
          if (loopError) {
            return failStep(loopError, "loop-detected");
          }

          emit({
            type: "tool_call",
            runId: slot.runId,
            step,
            callId: call.id,
            tool: call.name,
            args: parsedArgs,
          });

          const outcome = await executeAiToolCall({
            activeTools,
            toolName: call.name,
            parsedArgs,
            parseError,
            signal: slot.abortController.signal,
            now: this.now,
          });
          if (outcome.kind === "fatal") {
            return failStep(outcome.error.message, outcome.error.code, {
              denied: outcome.error.denied,
            });
          }
          if (outcome.kind === "aborted") {
            return failStep(
              slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`,
              "aborted",
              { status: slot.abortStatus },
            );
          }

          toolCalls.push({
            step,
            callId: call.id,
            tool: call.name,
            ok: outcome.ok,
            durationMs: outcome.durationMs,
            ...(outcome.error ? { error: outcome.error } : {}),
          });

          emit({
            type: "tool_result",
            runId: slot.runId,
            step,
            callId: call.id,
            tool: call.name,
            ok: outcome.ok,
            ...(outcome.ok
              ? { preview: outcome.content.slice(0, 200) }
              : { error: outcome.error ?? "Tool call failed." }),
          });

          conversation.push({
            role: "tool",
            tool_call_id: call.id,
            content: outcome.content,
          });
        }
      }

      return failStep(`AI run reached the step limit (${req.maxSteps}).`, "max-steps");
    } catch (failure) {
      if (activeStep && !activeStep.settled) {
        const stepReservation = activeStep;
        await this.spend.settleFailure({
          reservation: stepReservation,
          failure,
          apiKey,
          getRunSpentUsd: () => runSpentUsd,
          setRunSpentUsd: (nextUsd) => {
            runSpentUsd = nextUsd;
          },
        });
        if (activeStep === stepReservation) activeStep = null;
      }
      if (slot.abortController.signal.aborted) {
        return failStep(slot.abortReason ?? `AI run aborted (${INTERRUPTED_DETAIL}).`, "aborted", {
          status: slot.abortStatus,
        });
      }
      const message = failure instanceof Error ? failure.message : String(failure);
      return failStep(message, "provider-error");
    } finally {
      if (activeStep) {
        this.spend.release(activeStep);
        activeStep = null;
      }
    }
  }
}
