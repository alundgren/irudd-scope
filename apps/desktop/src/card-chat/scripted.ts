import { randomUUID } from "node:crypto";
import { STANDARD_SPEED } from "./contract.ts";
import type { ChatHarness, HarnessImage } from "./harness.ts";

/** One thing the scripted agent does in a turn: say text, call a tool, or wait for a test release. */
export type ScriptedStep =
  | { say: string }
  | { call: string; input?: Record<string, unknown> }
  | { wait: string };

/** What a test gives the scripted agent and reads back, kept on `globalThis.scopeScriptedChat`. */
export type ScriptedChat = {
  /** The steps that answer each message, by the message's text. */
  turns: Record<string, ScriptedStep[]>;
  /** The names of the tools the last session was offered. */
  tools: string[];
  /** Every tool answer so far, as the agent received it. */
  answers: { tool: string; ok: boolean; text: string; png?: string }[];
  /** Every user message delivered to the harness, including attached images. */
  messages: { text: string; images: readonly HarnessImage[] }[];
  /** Releases any scripted turn paused at `{ wait: name }`. */
  release: (name: string) => void;
};

/**
 * The agent tests chat with. It runs in main, starts no program and reaches no network: each
 * message plays the steps a test scripted for it against the card's real tools, and reports
 * them with the same events a real program's harness sends.
 */
export function scriptedHarness(): ChatHarness {
  const pendingWaits = new Map<string, Set<() => void>>();
  const script: ScriptedChat = {
    turns: {},
    tools: [],
    answers: [],
    messages: [],
    release(name: string) {
      const waiting = pendingWaits.get(name);
      if (!waiting) return;
      pendingWaits.delete(name);
      for (const wake of waiting) wake();
    },
  };
  Object.assign(globalThis, { scopeScriptedChat: script });
  return {
    id: "claude",
    label: "Scripted agent",
    available: async () => true,
    models: async () => [
      {
        id: "scripted",
        label: "Scripted",
        efforts: [],
        speeds: [{ id: STANDARD_SPEED, label: "Standard" }],
        isDefault: true,
      },
    ],
    async start({ tools, onEvent }) {
      script.tools = tools.map((tool) => tool.name);
      let open = true;
      let running = false;
      const waiters = new Set<() => void>();
      const wakeAll = () => {
        for (const wake of [...waiters]) wake();
      };
      const play = async (message: string) => {
        running = true;
        try {
          const steps = script.turns[message];
          if (!steps) throw new Error(`No scripted turn answers "${message}".`);
          for (const step of steps) {
            if (!open) return;
            if ("say" in step) {
              onEvent({ type: "text", text: step.say });
              continue;
            }
            if ("wait" in step) {
              await new Promise<void>((resolve) => {
                const done = () => {
                  waiters.delete(done);
                  pendingWaits.get(step.wait)?.delete(done);
                  resolve();
                };
                waiters.add(done);
                let set = pendingWaits.get(step.wait);
                if (!set) {
                  set = new Set();
                  pendingWaits.set(step.wait, set);
                }
                set.add(done);
              });
              continue;
            }
            const tool = tools.find((entry) => entry.name === step.call);
            if (!tool) throw new Error(`The card offers no tool named ${step.call}.`);
            const id = randomUUID();
            onEvent({ type: "tool-start", id, name: tool.label });
            const answer = await tool.call(step.input ?? {});
            script.answers.push({ tool: tool.name, ...answer });
            onEvent({
              type: "tool-end",
              id,
              ok: answer.ok,
              ...(answer.ok ? {} : { error: answer.text }),
            });
          }
          if (open) onEvent({ type: "turn-end", state: "done" });
        } finally {
          running = false;
        }
      };
      const close = () => {
        open = false;
        wakeAll();
      };
      const stop = () => {
        if (!open) return;
        const wasRunning = running;
        open = false;
        wakeAll();
        if (wasRunning) onEvent({ type: "turn-end", state: "stopped" });
      };
      return {
        // Like a real program, the turn runs after the message is accepted.
        send: async (message, _run, images) => {
          script.messages.push({ text: message, images: images ?? [] });
          void play(message).catch((error: Error) =>
            onEvent({ type: "turn-end", state: "failed", error: error.message }),
          );
        },
        approve: () => {},
        stop,
        close,
      };
    },
  };
}
