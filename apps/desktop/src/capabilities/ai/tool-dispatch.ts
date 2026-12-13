import { z } from "zod";
import type { AppWindowTools } from "@irudd-scope/protocol/apps";
import type { ArtifactStore } from "../../library/store.ts";
import type { AppCapabilitiesSnapshot } from "../contract.ts";
import { buildAppGitHubWorkspaceAgentTools } from "../github-workspace/agent-tools.ts";
import {
  LiveDriveError,
  type LiveDriveExecuteInput,
  type LiveDriveExecuteResult,
} from "../live-drive.ts";
import { capJsonEscapedText } from "../text-bounds.ts";
import {
  executeAppVfsOperation,
  formatVfsToolResult,
  VFS_TOOL_SPECS,
  type VfsToolExecutionResult,
  type VfsToolSpec,
} from "../vfs/agent-tools.ts";
import type { VfsAuthor } from "../vfs/types.ts";
import {
  canonicalJson,
  MAX_AI_TOOL_RESULT_BYTES,
  MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS,
} from "./config.ts";
import type { OpenRouterToolDefinition } from "./openrouter.ts";
import { FatalRunError } from "./spend.ts";
import { WEB_SEARCH_TOOL_DEFINITION, WEB_SEARCH_TOOL_NAME } from "./web-search.ts";

/**
 * Caps a tool result string so its JSON-escaped UTF-8 byte length stays strictly
 * within `maxJsonBytes` (default 64 KiB).
 */
export function capToolResultText(raw: unknown, maxJsonBytes = MAX_AI_TOOL_RESULT_BYTES): string {
  return capJsonEscapedText(raw, maxJsonBytes);
}

function zodFieldsToJsonSchema(fields: z.ZodRawShape): Record<string, unknown> {
  const raw = z.toJSONSchema(z.object(fields)) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = raw;
  return rest;
}

export function withTimeout<T>(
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

export type ResolvedToolExecutor = {
  readonly definition: OpenRouterToolDefinition;
  readonly execute: (
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; text: string }>;
};

export type AppVfsToolCaller = (input: {
  readonly tabId: string;
  readonly actor: VfsAuthor;
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly causeId: string;
}) => Promise<VfsToolExecutionResult>;

export type AssembleToolsResult =
  | {
      readonly ok: true;
      readonly activeTools: Map<string, ResolvedToolExecutor>;
      readonly definitions: OpenRouterToolDefinition[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code: "tool-denied" | "unknown-tool";
      readonly denied: boolean;
    };

/**
 * Validates and assembles all requested host (`vfs_*`, `github_*`, `web_search`) and
 * WebMCP (`ui_*`, `app_*`) tools before any OpenRouter request is sent.
 */
export function assembleAiRunTools(input: {
  readonly requestedTools: readonly string[];
  readonly grants: AppCapabilitiesSnapshot["grants"];
  readonly artifacts: ArtifactStore;
  readonly tabId: string;
  readonly windowId: string;
  readonly actor: VfsAuthor;
  readonly causeId: string;
  readonly toolTimeoutMs: number;
  readonly callAppVfsTool?: AppVfsToolCaller;
  readonly listWindowWebMcpTools: (tabId: string, windowId: string) => AppWindowTools | undefined;
  readonly executeWebMcpTool: (
    driveInput: Omit<LiveDriveExecuteInput, "availableScreens">,
  ) => Promise<LiveDriveExecuteResult>;
  readonly runWebSearch: (
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; text: string }>;
}): AssembleToolsResult {
  const vfsSpecMap = new Map<string, VfsToolSpec>(VFS_TOOL_SPECS.map((spec) => [spec.name, spec]));

  const githubTools = buildAppGitHubWorkspaceAgentTools({
    artifacts: input.artifacts,
    tabId: input.tabId,
    harness: "ai",
    actor: input.actor,
    getTurnId: () => input.causeId,
  });
  const githubToolMap = new Map(githubTools.map((tool) => [tool.name, tool]));

  const windowTools = input.listWindowWebMcpTools(input.tabId, input.windowId);
  const webMcpMap = new Map((windowTools?.tools ?? []).map((tool) => [tool.name, tool]));

  const activeTools = new Map<string, ResolvedToolExecutor>();
  for (const toolName of input.requestedTools) {
    const vfsSpec = vfsSpecMap.get(toolName);
    if (vfsSpec) {
      if (!input.grants.vfs.enabled) {
        return {
          ok: false,
          error: `Tool "${toolName}" requires the "vfs" capability to be enabled for this app.`,
          code: "tool-denied",
          denied: true,
        };
      }
      activeTools.set(toolName, {
        definition: {
          type: "function",
          function: {
            name: vfsSpec.name,
            description: vfsSpec.description,
            parameters: zodFieldsToJsonSchema(vfsSpec.input),
          },
        },
        execute: (args, signal) => {
          const invoke = input.callAppVfsTool
            ? input.callAppVfsTool({
                tabId: input.tabId,
                actor: input.actor,
                tool: vfsSpec.name,
                input: args,
                causeId: input.causeId,
              })
            : executeAppVfsOperation({
                artifacts: input.artifacts,
                tabId: input.tabId,
                actor: input.actor,
                op: vfsSpec.op,
                input: args,
                causeId: input.causeId,
                pausePolicy: "block-all",
              });
          return withTimeout(
            invoke.then((res) => formatVfsToolResult(vfsSpec.op, res)),
            input.toolTimeoutMs,
            signal,
            `Tool "${toolName}" timed out after ${Math.round(input.toolTimeoutMs / 1000)} seconds.`,
          );
        },
      });
      continue;
    }

    const githubTool = githubToolMap.get(toolName);
    if (githubTool) {
      if (!input.grants["github-workspace"].enabled) {
        return {
          ok: false,
          error: `Tool "${toolName}" requires the "github-workspace" capability to be enabled for this app.`,
          code: "tool-denied",
          denied: true,
        };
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
            input.toolTimeoutMs,
            signal,
            `Tool "${toolName}" timed out after ${Math.round(input.toolTimeoutMs / 1000)} seconds.`,
          ),
      });
      continue;
    }

    if (toolName === WEB_SEARCH_TOOL_NAME) {
      if (!input.grants["web-search"].enabled) {
        return {
          ok: false,
          error:
            'Tool "web_search" requires the "web-search" capability to be enabled for this app.',
          code: "tool-denied",
          denied: true,
        };
      }
      activeTools.set(toolName, {
        definition: WEB_SEARCH_TOOL_DEFINITION,
        execute: (args, signal) => input.runWebSearch(args, signal),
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
                tabId: input.tabId,
                actor: input.actor,
                action: "snapshot",
                windowId: input.windowId,
                causeId: input.causeId,
                signal,
              };
            } else if (toolName === "ui_query") {
              driveInput = {
                tabId: input.tabId,
                actor: input.actor,
                action: "query",
                windowId: input.windowId,
                query: args,
                causeId: input.causeId,
                signal,
              };
            } else if (toolName === "ui_act") {
              const steps = Array.isArray(args.steps) ? args.steps : [];
              driveInput = {
                tabId: input.tabId,
                actor: input.actor,
                action: "act",
                windowId: input.windowId,
                steps,
                causeId: input.causeId,
                signal,
              };
            } else if (toolName === "ui_navigate") {
              const screen = typeof args.screen === "string" ? args.screen : "";
              driveInput = {
                tabId: input.tabId,
                actor: input.actor,
                action: "navigate",
                windowId: input.windowId,
                screen,
                causeId: input.causeId,
                signal,
              };
            } else {
              driveInput = {
                tabId: input.tabId,
                actor: input.actor,
                action: "call_tool",
                windowId: input.windowId,
                tool: toolName,
                args,
                causeId: input.causeId,
                signal,
              };
            }
            const res = await input.executeWebMcpTool(driveInput);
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

    return {
      ok: false,
      error: `Unknown or unavailable tool "${toolName}".`,
      code: "unknown-tool",
      denied: false,
    };
  }

  return {
    ok: true,
    activeTools,
    definitions: [...activeTools.values()].map((entry) => entry.definition),
  };
}

export function parseToolCallArguments(argumentsText: string): {
  readonly parsedArgs: Record<string, unknown>;
  readonly parseError: string | null;
} {
  try {
    const decoded = JSON.parse(argumentsText || "{}") as unknown;
    if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
      return { parsedArgs: decoded as Record<string, unknown>, parseError: null };
    }
    return { parsedArgs: {}, parseError: "Tool arguments must be a JSON object." };
  } catch {
    return { parsedArgs: {}, parseError: "Tool arguments were not valid JSON." };
  }
}

/** Tracks consecutive identical tool calls using canonicalized JSON arguments. */
export class IdenticalCallBreaker {
  private lastSignature: string | null = null;
  private consecutive = 0;

  check(
    toolName: string,
    parsedArgs: Record<string, unknown>,
    parseError: string | null,
    rawArgumentsText: string,
  ): string | null {
    const signature = `${toolName}:${parseError ? rawArgumentsText : canonicalJson(parsedArgs)}`;
    if (signature === this.lastSignature) {
      this.consecutive += 1;
    } else {
      this.lastSignature = signature;
      this.consecutive = 1;
    }
    if (this.consecutive >= MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS) {
      return `Stopped AI run after ${MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS} consecutive identical tool calls (${toolName}).`;
    }
    return null;
  }
}

export type ToolCallExecutionOutcome =
  | {
      readonly kind: "result";
      readonly ok: boolean;
      readonly content: string;
      readonly error?: string;
      readonly durationMs: number;
    }
  | {
      readonly kind: "fatal";
      readonly error: FatalRunError;
    }
  | {
      readonly kind: "aborted";
    };

export async function executeAiToolCall(input: {
  readonly activeTools: ReadonlyMap<string, ResolvedToolExecutor>;
  readonly toolName: string;
  readonly parsedArgs: Record<string, unknown>;
  readonly parseError: string | null;
  readonly signal: AbortSignal;
  readonly now: () => number;
}): Promise<ToolCallExecutionOutcome> {
  const toolStarted = input.now();
  if (input.parseError) {
    return {
      kind: "result",
      ok: false,
      content: capToolResultText({ ok: false, error: input.parseError }),
      error: input.parseError,
      durationMs: Math.max(0, input.now() - toolStarted),
    };
  }
  const executor = input.activeTools.get(input.toolName);
  if (!executor) {
    const toolError = `Tool "${input.toolName}" is not available for this run.`;
    return {
      kind: "result",
      ok: false,
      content: capToolResultText({ ok: false, error: toolError }),
      error: toolError,
      durationMs: Math.max(0, input.now() - toolStarted),
    };
  }
  try {
    const answer = await executor.execute(input.parsedArgs, input.signal);
    return {
      kind: "result",
      ok: answer.ok,
      content: capToolResultText(answer.text),
      ...(answer.ok ? {} : { error: answer.text.slice(0, 300) }),
      durationMs: Math.max(0, input.now() - toolStarted),
    };
  } catch (failure) {
    if (failure instanceof FatalRunError) {
      return { kind: "fatal", error: failure };
    }
    if (input.signal.aborted) {
      return { kind: "aborted" };
    }
    const toolError = failure instanceof Error ? failure.message : String(failure);
    return {
      kind: "result",
      ok: false,
      content: capToolResultText({ ok: false, error: toolError }),
      error: toolError,
      durationMs: Math.max(0, input.now() - toolStarted),
    };
  }
}
