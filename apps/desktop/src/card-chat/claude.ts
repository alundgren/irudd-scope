import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  createSdkMcpServer,
  query,
  tool,
  type AccountInfo,
  type EffortLevel,
  type ModelInfo,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { effortLabel, STANDARD_SPEED, type ChatModel, type ToolAnswer } from "./contract.ts";
import {
  BILLED_TO_KEY,
  type ChatHarness,
  type HarnessEvent,
  type HarnessImage,
  type HarnessRun,
  type HarnessStart,
  type HarnessTool,
} from "./harness.ts";
import { envWithPath, startProgram, stopGroup, untilAborted } from "./process.ts";

/** Chat runs only on a Claude plan login, never on an API key or another provider. */
export function planName(account: AccountInfo): string | null {
  if (account.apiProvider !== "firstParty" || account.apiKeySource || !account.subscriptionType)
    return null;
  return account.subscriptionType;
}

const NOT_PLAN = "Claude Code isn't signed in with a Claude plan, so card chat can't use it.";
/** Claude's fast mode, the one speed above standard it offers. */
const FAST = "fast";
const EFFORTS: readonly string[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] satisfies EffortLevel[];
const effortOf = (run: HarnessRun) =>
  run.effort && EFFORTS.includes(run.effort) ? (run.effort as EffortLevel) : undefined;
/** Fast mode is a setting, so the standard speed turns it off and no choice leaves it alone. */
const fastOf = (run: HarnessRun) => (run.speed ? run.speed === FAST : undefined);

function chatModel(model: ModelInfo): ChatModel {
  const efforts = model.supportsEffort === false ? [] : (model.supportedEffortLevels ?? []);
  return {
    id: model.value,
    label: model.displayName || model.value,
    efforts: efforts.map((effort) => ({ id: effort, label: effortLabel(effort) })),
    speeds: [
      { id: STANDARD_SPEED, label: "Standard" },
      ...(model.supportsFastMode ? [{ id: FAST, label: "Fast" }] : []),
    ],
  };
}

/** Runs the person's claude in its own process group, so closing it stops what it started. */
function spawner(folder: string, children: Set<ChildProcess>): Options["spawnClaudeCodeProcess"] {
  return (options) => {
    const child = startProgram(options.command, options.args, {
      cwd: options.cwd ?? folder,
      env: options.env,
    });
    children.add(child);
    child.once("exit", () => children.delete(child));
    options.signal?.addEventListener("abort", () => stopGroup(child), { once: true });
    return child;
  };
}

/** Builds a Claude Agent SDK user message with optional base64 image content blocks. */
export function buildClaudeUserMessage(
  text: string,
  images?: readonly HarnessImage[],
): SDKUserMessage {
  if (!images?.length) {
    return {
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      session_id: "",
    };
  }
  const content: Exclude<SDKUserMessage["message"]["content"], string> = images.map((image) => ({
    type: "image" as const,
    source: {
      type: "base64" as const,
      media_type: image.mediaType,
      data: Buffer.from(image.bytes).toString("base64"),
    },
  }));
  if (text.trim()) {
    content.push({ type: "text" as const, text });
  }
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    session_id: "",
  };
}

/** Messages the person sends, handed to the SDK one at a time as they arrive. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly waiting: SDKUserMessage[] = [];
  private wake?: () => void;
  private ended = false;

  push(text: string, images?: readonly HarnessImage[]) {
    this.waiting.push(buildClaudeUserMessage(text, images));
    this.wake?.();
  }

  end() {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      const next = this.waiting.shift();
      if (next) yield next;
      else if (this.ended) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

/** How Claude names a tool on Scope's card server. */
const cardToolName = (tool: HarnessTool) => `mcp__scope__${tool.name}`;

const reply = (answer: ToolAnswer) => ({
  content: [
    { type: "text" as const, text: answer.text },
    ...(answer.png ? [{ type: "image" as const, data: answer.png, mimeType: "image/png" }] : []),
  ],
  ...(answer.ok ? {} : { isError: true }),
});

// Claude defers MCP tools until it searches for them; the card tools are the point of the chat.
const LOADED = { alwaysLoad: true };

function cardServer(tools: readonly HarnessTool[]) {
  return createSdkMcpServer({
    name: "scope",
    version: "1.0.0",
    tools: tools.map((entry) =>
      tool(
        entry.name,
        entry.description,
        entry.input,
        async (input) => reply(await entry.call(input)),
        LOADED,
      ),
    ),
  });
}

/** The text of a tool result, which is a string or a list of content blocks. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

/** A short line for the panel naming what a tool call does, such as the command it runs. */
function toolDetail(input: Record<string, unknown>): string | undefined {
  for (const key of ["command", "file_path", "path", "pattern", "url", "description"])
    if (typeof input[key] === "string") return (input[key] as string).slice(0, 300);
  return undefined;
}

function approvalTitle(name: string): string {
  if (name === "Bash") return "Run a command?";
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) return "Change a file?";
  return `Use ${name}?`;
}

function approvalDetail(input: Record<string, unknown>): string {
  return (toolDetail(input) ?? JSON.stringify(input, null, 2)).slice(0, 4000);
}

/**
 * Card chat through the person's own `claude` program and the Claude Agent SDK. The SDK's
 * defaults stay, so the session loads the person's settings, tools and MCP servers; Scope only
 * adds its card server and answers approvals in the panel.
 */
export function claudeHarness({
  program,
  path,
}: {
  /** Finds the person's claude program, or null when it is not installed. */
  program: () => Promise<string | null>;
  /** PATH for the program, including folders a GUI launch leaves out. */
  path: string | (() => Promise<string>);
}): ChatHarness {
  const resolvePath = async () => (typeof path === "function" ? path() : path);
  return {
    id: "claude",
    label: "Claude Code",
    available: async () => (await program()) !== null,
    async models(folder, signal) {
      const binary = await program();
      if (!binary) throw new Error("Scope can't find the claude program.");
      const stopped = "Claude Code stopped before it listed its models.";
      if (signal.aborted) throw new Error(stopped);
      const aborted = untilAborted(signal, stopped);
      // Starting the program answers with its models and account before any message is sent.
      const inbox = new Inbox();
      const children = new Set<ChildProcess>();
      const run = query({
        prompt: inbox,
        options: {
          pathToClaudeCodeExecutable: binary,
          cwd: folder,
          env: envWithPath(await resolvePath()),
          spawnClaudeCodeProcess: spawner(folder, children),
        },
      });
      try {
        if (!planName(await Promise.race([run.accountInfo(), aborted]))) throw new Error(NOT_PLAN);
        return (await Promise.race([run.supportedModels(), aborted])).map(chatModel);
      } finally {
        inbox.end();
        run.close();
        for (const child of children) stopGroup(child);
      }
    },
    async start({ folder, resume, tools, run: first, onEvent }: HarnessStart) {
      const binary = await program();
      if (!binary) throw new Error("Scope can't find the claude program.");
      const inbox = new Inbox();
      const children = new Set<ChildProcess>();
      const approvals = new Map<string, (allow: boolean) => void>();
      let stopping = false;
      let lastText = false;
      const emit = (event: HarnessEvent) => onEvent(event);
      // The card tools act only on the open card, so they never ask the person.
      const cardLabels = new Map(tools.map((entry) => [cardToolName(entry), entry.label]));

      let applied = first;
      const effort = effortOf(first);
      const fastMode = fastOf(first);
      const run = query({
        prompt: inbox,
        options: {
          pathToClaudeCodeExecutable: binary,
          cwd: folder,
          ...(resume ? { resume } : {}),
          ...(first.model ? { model: first.model } : {}),
          ...(effort ? { effort } : {}),
          ...(fastMode !== undefined ? { settings: { fastMode } } : {}),
          env: envWithPath(await resolvePath()),
          mcpServers: { scope: cardServer(tools) },
          canUseTool: (name, input, { signal }) =>
            new Promise((resolve) => {
              if (cardLabels.has(name)) {
                resolve({ behavior: "allow", updatedInput: input });
                return;
              }
              const id = randomUUID();
              const answer = (allow: boolean) => {
                approvals.delete(id);
                resolve(
                  allow
                    ? { behavior: "allow", updatedInput: input }
                    : { behavior: "deny", message: "The person denied this in Scope." },
                );
              };
              approvals.set(id, answer);
              signal.addEventListener("abort", () => answer(false), { once: true });
              emit({
                type: "approval",
                id,
                title: approvalTitle(name),
                detail: approvalDetail(input),
              });
            }),
          spawnClaudeCodeProcess: spawner(folder, children),
        },
      });

      const close = () => {
        inbox.end();
        for (const answer of approvals.values()) answer(false);
        run.close();
        for (const child of children) stopGroup(child);
      };

      // The account check happens before any message is sent, so it costs nothing.
      let account: AccountInfo;
      try {
        account = await run.accountInfo();
      } catch (error) {
        close();
        throw error;
      }
      const plan = planName(account);
      if (!plan) {
        emit({ type: "blocked", reason: BILLED_TO_KEY });
        close();
        return { send: async () => {}, approve: () => {}, stop: () => {}, close: () => {} };
      }
      // The header already names Claude Code; the plan reads like "Claude Max".
      emit({ type: "account", label: `${plan.replace(/^Claude\s+/i, "")} plan` });

      const receive = (message: SDKMessage) => {
        if (message.type === "system" && message.subtype === "init")
          emit({ type: "session", id: message.session_id });
        else if (message.type === "assistant") {
          for (const block of message.message.content) {
            if (block.type === "text" && block.text) {
              emit({ type: "text", text: lastText ? `\n\n${block.text}` : block.text });
              lastText = true;
            } else if (block.type === "tool_use") {
              const input = (block.input ?? {}) as Record<string, unknown>;
              const detail = toolDetail(input);
              emit({
                type: "tool-start",
                id: block.id,
                name: cardLabels.get(block.name) ?? block.name,
                ...(detail ? { detail } : {}),
              });
              lastText = false;
            }
          }
        } else if (message.type === "user" && Array.isArray(message.message.content)) {
          for (const block of message.message.content)
            if (typeof block === "object" && block.type === "tool_result") {
              const failed = block.is_error === true;
              const error = failed ? resultText(block.content) : "";
              emit({
                type: "tool-end",
                id: block.tool_use_id,
                ok: !failed,
                ...(error ? { error } : {}),
              });
            }
        } else if (message.type === "result") {
          lastText = false;
          const stopped = stopping;
          stopping = false;
          if (message.subtype === "success" && !message.is_error)
            emit({ type: "turn-end", state: "done" });
          else if (stopped) emit({ type: "turn-end", state: "stopped" });
          else
            emit({
              type: "turn-end",
              state: "failed",
              error:
                "errors" in message && message.errors.length
                  ? message.errors.join(" ").slice(0, 500)
                  : "Claude could not finish the turn.",
            });
        }
      };
      void (async () => {
        try {
          for await (const message of run) receive(message);
          emit({ type: "exit" });
        } catch (error) {
          emit({ type: "exit", error: error instanceof Error ? error.message : undefined });
        } finally {
          close();
        }
      })();

      return {
        send: async (text, next, images) => {
          // A choice changed in Settings applies from this message on.
          if (next.model !== applied.model) await run.setModel(next.model);
          if (effortOf(next) !== effortOf(applied) || fastOf(next) !== fastOf(applied))
            await run.applyFlagSettings({
              effortLevel: effortOf(next) ?? null,
              fastMode: fastOf(next) ?? null,
            });
          applied = next;
          inbox.push(text, images);
        },
        approve: (id, allow) => approvals.get(id)?.(allow),
        stop: () => {
          stopping = true;
          for (const answer of approvals.values()) answer(false);
          void run.interrupt().catch(() => {});
        },
        close,
      };
    },
  };
}
