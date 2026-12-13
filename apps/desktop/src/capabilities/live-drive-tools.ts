import { z } from "zod";
import { APP_TAB_TYPE } from "../canvas-records/contract.ts";
import type { Workspace } from "../workspace/contract.ts";
import type { AppCapabilitiesService } from "./service.ts";
import type { CapabilityActor } from "./contract.ts";

export type LiveDriveToolAnswer = {
  readonly ok: boolean;
  readonly text: string;
};

export type LiveDriveAgentTool = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly input: z.ZodRawShape;
  readonly call: (input: Record<string, unknown>) => Promise<LiveDriveToolAnswer>;
};

export type LiveDriveToolsProviderContext = {
  readonly target: { readonly tabId: string; readonly cardId: string };
  readonly harness: string;
  readonly getTurnId: () => string | undefined;
};

const USE_APP_INPUT = {
  action: z.enum(["list_tools", "snapshot", "query", "act", "navigate", "call_tool"]),
  windowId: z.string().min(1).max(128).optional(),
  screen: z.string().min(1).max(64).optional(),
  steps: z
    .array(
      z.object({
        ref: z.string().min(1).max(200),
        action: z.string().min(1).max(64),
        args: z.array(z.unknown()).optional(),
      }),
    )
    .min(1)
    .max(50)
    .optional(),
  query: z
    .object({
      text: z.string().max(200).optional(),
      within: z.string().max(200).optional(),
      kind: z.string().max(100).optional(),
      closed: z.boolean().optional(),
      from: z.number().int().min(0).optional(),
    })
    .optional(),
  tool: z.string().min(1).max(64).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
} satisfies z.ZodRawShape;

/**
 * Creates a generic extra-tools provider for CardChats that offers `use_app` on
 * standalone `app` tabs so built-in chat can discover and drive live WebMCP tools
 * alongside `edit_prototype` (code edits) and `inspect_prototype` (offscreen preview).
 */
export function createAppLiveDriveToolsProvider({
  capabilities,
  workspace,
}: {
  capabilities: AppCapabilitiesService;
  workspace: () => Promise<Workspace>;
}): (context: LiveDriveToolsProviderContext) => Promise<LiveDriveAgentTool[]> {
  return async ({ target, harness }) => {
    const ws = await workspace();
    const tab = ws.tabs.find((entry) => entry.id === target.tabId);
    if (!tab || tab.type !== APP_TAB_TYPE) return [];

    const actor = `agent:${harness}` as CapabilityActor;

    return [
      {
        name: "use_app",
        label: "Use live app",
        description: [
          "Inspect and drive the currently mounted live app UI (or an open floating window) via WebMCP without editing code records or reloading the frame.",
          'Use `action: "list_tools"` to discover live `ui_*` and app-registered `app_*` WebMCP tools plus granted host capabilities.',
          'Use `action: "snapshot"` or `"query"` to inspect live ui-sdk components, `"act"` with `steps` to interact with them (controls marked `data-agent-confirm` pause for person approval), `"navigate"` with `screen` to switch screens, and `"call_tool"` with `tool: "app_<name>"` and optional `args` to invoke an app-registered WebMCP tool.',
          "Pass optional `windowId` to target an open floating window instead of the main frame. Fails if the app tab is not currently mounted or if another driver is active.",
        ].join("\n"),
        input: USE_APP_INPUT,
        async call(rawInput) {
          const parsed = z.object(USE_APP_INPUT).safeParse(rawInput);
          if (!parsed.success) {
            return {
              ok: false,
              text: `Invalid input: ${z.prettifyError(parsed.error).slice(0, 600)}`,
            };
          }
          const data = parsed.data;
          try {
            if (data.action === "list_tools") {
              const tools = await capabilities.listAppTools(target.tabId);
              return { ok: true, text: JSON.stringify(tools) };
            }
            const driven = await capabilities.driveApp({
              tabId: target.tabId,
              actor,
              action: data.action,
              ...(data.windowId !== undefined ? { windowId: data.windowId } : {}),
              ...(data.screen !== undefined ? { screen: data.screen } : {}),
              ...(data.steps !== undefined ? { steps: data.steps } : {}),
              ...(data.query !== undefined ? { query: data.query } : {}),
              ...(data.tool !== undefined ? { tool: data.tool } : {}),
              ...(data.args !== undefined ? { args: data.args } : {}),
            });
            return { ok: true, text: JSON.stringify(driven) };
          } catch (error) {
            return {
              ok: false,
              text: error instanceof Error ? error.message : String(error),
            };
          }
        },
      },
    ];
  };
}
