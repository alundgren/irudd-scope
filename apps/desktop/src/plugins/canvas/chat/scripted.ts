import { randomUUID } from "node:crypto";
import { STANDARD_SPEED } from "./contract.ts";
import type { ChatHarness } from "./harness.ts";

/** One thing the scripted agent does in a turn: say text, or call one of the card's tools. */
export type ScriptedStep = { say: string } | { call: string; input?: Record<string, unknown> };

/** What a test gives the scripted agent and reads back, kept on `globalThis.scopeScriptedChat`. */
export type ScriptedChat = {
  /** The steps that answer each message, by the message's text. */
  turns: Record<string, ScriptedStep[]>;
  /** The names of the tools the last session was offered. */
  tools: string[];
  /** Every tool answer so far, as the agent received it. */
  answers: { tool: string; ok: boolean; text: string; png?: string }[];
};

/**
 * The agent tests chat with. It runs in main, starts no program and reaches no network: each
 * message plays the steps a test scripted for it against the card's real tools, and reports
 * them with the same events a real program's harness sends.
 */
export function scriptedHarness(): ChatHarness {
  const script: ScriptedChat = { turns: {}, tools: [], answers: [] };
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
      const play = async (message: string) => {
        const steps = script.turns[message];
        if (!steps) throw new Error(`No scripted turn answers "${message}".`);
        for (const step of steps) {
          if (!open) return;
          if ("say" in step) {
            onEvent({ type: "text", text: step.say });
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
      };
      const close = () => {
        open = false;
      };
      return {
        // Like a real program, the turn runs after the message is accepted.
        send: async (message) =>
          void play(message).catch((error: Error) =>
            onEvent({ type: "turn-end", state: "failed", error: error.message }),
          ),
        approve: () => {},
        stop: close,
        close,
      };
    },
  };
}
