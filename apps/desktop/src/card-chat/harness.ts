import type { z } from "zod";
import type {
  ChatHarnessId,
  ChatImageMediaType,
  ChatModel,
  ChatTarget,
  ToolAnswer,
} from "./contract.ts";

/** One validated image attachment handed to a running harness turn. */
export type HarnessImage = {
  id: string;
  mediaType: ChatImageMediaType;
  bytes: Uint8Array;
  name?: string;
};

/** What a running harness tells the panel. Text arrives in pieces and is joined per turn. */
export type HarnessEvent =
  | { type: "account"; label: string }
  | { type: "blocked"; reason: string }
  | { type: "session"; id: string }
  | { type: "text"; text: string }
  | { type: "tool-start"; id: string; name: string; detail?: string }
  /** `error` is what the tool told the agent when it failed. */
  | { type: "tool-end"; id: string; ok: boolean; error?: string }
  | { type: "approval"; id: string; title: string; detail: string }
  | { type: "turn-end"; state: "done" | "stopped" | "failed"; error?: string }
  | { type: "notice"; text: string }
  | { type: "exit"; error?: string };

/** Why chat stays off when a program would bill an API key instead of the person's plan. */
export const BILLED_TO_KEY = "This would be billed to your API key, so chat is off.";

/**
 * One of the open card's tools, bound to one chat. A harness offers it to the agent under
 * `name`, shows `label` in the panel while it runs, and never asks the person before a call.
 */
export type HarnessTool = {
  name: string;
  label: string;
  description: string;
  /**
   * The parameters, which a harness also turns into JSON Schema. Read and extra tools check
   * them again in `call`; the edit tool leaves its `changes` to the card type's `plan`.
   */
  input: z.ZodRawShape;
  call: (input: Record<string, unknown>) => Promise<ToolAnswer>;
};

/** The model, reasoning level and speed for a turn. Missing ones stay the program's default. */
export type HarnessRun = { model?: string; effort?: string; speed?: string };

export type HarnessStart = {
  target: ChatTarget;
  /** What the first turn uses; each `send` names what its own turn uses. */
  run: HarnessRun;
  /** Empty when the card's type has no agent tools. */
  tools: readonly HarnessTool[];
  /** The card's own working folder in the OS temp folder. */
  folder: string;
  /** The harness session to continue, saved from an earlier `session` event. */
  resume?: string;
  onEvent: (event: HarnessEvent) => void;
};

/** One running conversation with the person's own claude or codex program. */
export type HarnessSession = {
  send: (text: string, run: HarnessRun, images?: readonly HarnessImage[]) => Promise<void>;
  approve: (id: string, allow: boolean) => void;
  stop: () => void;
  close: () => void;
};

/** A program Scope can chat through. claude-chat and codex-chat each add one. */
export type ChatHarness = {
  id: ChatHarnessId;
  label: string;
  /** Whether the program is installed. It only looks; it never runs the program. */
  available: () => Promise<boolean>;
  /**
   * Asks the program which models the person's login offers. It sends no message, so it costs
   * nothing. It fails with a message for the person, such as when the login is an API key.
   * Aborting `signal` stops the program and everything it started, and fails the request.
   */
  models: (folder: string, signal: AbortSignal) => Promise<ChatModel[]>;
  start: (options: HarnessStart) => Promise<HarnessSession>;
};
