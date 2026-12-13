import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import {
  boundDriveResult,
  LiveDriveCoordinator,
  LiveDriveError,
} from "../../apps/desktop/src/capabilities/live-drive.ts";
import {
  isValidCustomWebMcpName,
  normalizeReportedWebMcpTools,
  sanitizeWebMcpInputSchema,
} from "../../apps/desktop/src/capabilities/webmcp-contract.ts";
import {
  getActiveCauseId,
  installWebMcpRegistry,
  runWithCauseId,
  type ModelContextLike,
} from "../../apps/desktop/src/capabilities/webmcp.ts";
import type {
  AppDriveAbortEvent,
  AppDriveCommandEvent,
  AppDriveStateEvent,
  AppLiveDriveTraceEntry,
} from "../../apps/desktop/src/capabilities/contract.ts";
import { ConsoleUiTab } from "../../apps/desktop/src/plugins/app/console-ui-tab.tsx";
import {
  buildActivityRows,
  mergeDriveTraceEntries,
} from "../../apps/desktop/src/plugins/app/debug-console-model.ts";
import { artifactRequest } from "@irudd-scope/protocol/remote";

afterEach(cleanup);

describe("WebMCP registry and namespacing", () => {
  test("installs one shared modelContext onto navigator and document and wraps native modelContext", async () => {
    const nativeRegistered: string[] = [];
    const nativeUnregistered: string[] = [];
    let providedCount = 0;
    let clearedCount = 0;
    const nativeContext: ModelContextLike = {
      async registerTool(tool) {
        nativeRegistered.push(tool.name);
      },
      unregisterTool(name) {
        nativeUnregistered.push(name);
      },
      provideContext(input) {
        providedCount = input.tools?.length ?? 0;
      },
      clearContext() {
        clearedCount += 1;
      },
    };
    const navTarget: { modelContext?: ModelContextLike } = { modelContext: nativeContext };
    const docTarget: { modelContext?: ModelContextLike } = {};

    const controller = installWebMcpRegistry({ navigator: navTarget, document: docTarget });
    expect(navTarget.modelContext).toBe(docTarget.modelContext);
    expect(navTarget.modelContext).toBe(controller.modelContext);

    const changes: number[] = [];
    const stopWatch = controller.onChange((snap) => changes.push(snap.appTools.length));

    const handle = await navTarget.modelContext!.registerTool({
      name: "create_note",
      description: "Create a note",
      inputSchema: { type: "object", properties: { title: { type: "string" } } },
      execute: (args) => ({ created: args.title }),
    });
    expect(nativeRegistered).toEqual(["create_note"]);
    expect(controller.hasAppTool("create_note")).toBe(true);
    expect(await controller.executeAppTool("create_note", { title: "Hello" })).toEqual({
      created: "Hello",
    });

    await Promise.resolve();
    expect(changes).toEqual([1]);

    // provideContext and clearContext manage context-scoped tools without erasing explicit registerTool entries
    void docTarget.modelContext!.provideContext?.({
      tools: [
        { name: "ctx_one", description: "One", execute: () => 1 },
        { name: "ctx_two", description: "Two", execute: () => 2 },
      ],
    });
    expect(providedCount).toBe(2);
    expect(controller.hasAppTool("ctx_one")).toBe(true);
    expect(controller.hasAppTool("ctx_two")).toBe(true);
    expect(controller.hasAppTool("create_note")).toBe(true);

    void docTarget.modelContext!.clearContext?.();
    expect(clearedCount).toBe(1);
    expect(controller.hasAppTool("ctx_one")).toBe(false);
    expect(controller.hasAppTool("ctx_two")).toBe(false);
    expect(controller.hasAppTool("create_note")).toBe(true);

    // AbortSignal cleanup unregisters cleanly
    const ac = new AbortController();
    await docTarget.modelContext!.registerTool(
      { name: "temp_tool", description: "Temp", execute: () => "ok" },
      { signal: ac.signal },
    );
    expect(controller.hasAppTool("temp_tool")).toBe(true);
    ac.abort();
    expect(controller.hasAppTool("temp_tool")).toBe(false);

    // Handle unregister & unregisterTool both remove tools cleanly
    handle?.unregister();
    expect(controller.hasAppTool("create_note")).toBe(false);
    expect(nativeUnregistered).toContain("create_note");

    await navTarget.modelContext!.registerTool({
      name: "manual_remove",
      execute: () => null,
    });
    void navTarget.modelContext!.unregisterTool?.("manual_remove");
    expect(controller.hasAppTool("manual_remove")).toBe(false);
    stopWatch();
  });

  test("isolates ui-sdk registered tools from custom app tools and enforces app_ prefixing", async () => {
    const navTarget: { modelContext?: ModelContextLike } = {};
    const docTarget: { modelContext?: ModelContextLike } = {};
    const controller = installWebMcpRegistry({ navigator: navTarget, document: docTarget });

    controller.withUiSdkRegistration(() => {
      void docTarget.modelContext!.registerTool({
        name: "snapshot",
        description: "UI snapshot",
        execute: () => [{ ref: "c1", component: "button", actions: ["press"] }],
      });
      void docTarget.modelContext!.registerTool({
        name: "act",
        description: "UI act",
        execute: () => ({ ok: true }),
      });
    });

    // App registering a custom tool also named "snapshot" does not overwrite ui-sdk snapshot
    await navTarget.modelContext!.registerTool({
      name: "snapshot",
      description: "Custom domain snapshot",
      execute: () => ({ domain: true }),
    });

    expect(await controller.executeUiTool("snapshot", {})).toEqual([
      { ref: "c1", component: "button", actions: ["press"] },
    ]);
    expect(await controller.executeAppTool("snapshot", {})).toEqual({ domain: true });

    const normalized = normalizeReportedWebMcpTools({
      uiTools: controller.snapshot().uiTools,
      appTools: [
        ...controller.snapshot().appTools,
        { name: "bad name!", description: "invalid space" },
        { name: "123starts_digit", description: "invalid digit" },
        { name: "../traversal", description: "invalid chars" },
        { name: "__proto__", description: "forbidden" },
        {
          name: "valid_tool-1",
          description: "ok",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });

    expect(normalized.uiTools.map((t) => t.name)).toEqual(["ui_snapshot", "ui_act"]);
    expect(normalized.appTools.map((t) => t.name)).toEqual(["app_snapshot", "app_valid_tool-1"]);
    expect(normalized.rejected).toEqual([
      "bad name!",
      "123starts_digit",
      "../traversal",
      "__proto__",
    ]);
    expect(isValidCustomWebMcpName("create_note")).toBe(true);
    expect(isValidCustomWebMcpName("has space")).toBe(false);
    expect(sanitizeWebMcpInputSchema({ type: "array" })).toBeNull();
  });

  test("runWithCauseId scopes active causeId and restores cleanly on completion or throw", async () => {
    expect(getActiveCauseId()).toBeNull();
    const seen = await runWithCauseId("drive-abc", async () => {
      expect(getActiveCauseId()).toBe("drive-abc");
      await Promise.resolve();
      return getActiveCauseId();
    });
    expect(seen).toBe("drive-abc");
    expect(getActiveCauseId()).toBeNull();

    await expect(
      runWithCauseId("drive-err", async () => {
        expect(getActiveCauseId()).toBe("drive-err");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(getActiveCauseId()).toBeNull();
  });
});

describe("LiveDriveCoordinator", () => {
  const TAB_ID = "11111111-1111-4111-8111-111111111111";

  function createHarness(timeoutMs = 5_000) {
    const frames = new Map<string, { tabId: string; windowId: string; channel: string }>();
    const commands: AppDriveCommandEvent[] = [];
    const aborts: AppDriveAbortEvent[] = [];
    const states: AppDriveStateEvent[] = [];
    const traces: AppLiveDriveTraceEntry[] = [];
    const logs: Record<string, unknown>[] = [];
    const coordinator = new LiveDriveCoordinator({
      findFrame: (tabId, windowId) => frames.get(`${tabId}:${windowId}`),
      sendCommand: (event) => commands.push(event),
      sendAbort: (event) => aborts.push(event),
      sendState: (event) => states.push(event),
      sendTrace: (entry) => traces.push(entry),
      recordLog: async (entry) => {
        logs.push(entry);
      },
      timeoutMs,
    });
    return { frames, commands, aborts, states, traces, logs, coordinator };
  }

  test("tracks main and floating window tools separately and enforces single-driver lock + code-edit lock + Stop abort", async () => {
    const { frames, commands, aborts, states, coordinator } = createHarness();
    frames.set(`${TAB_ID}:main`, { tabId: TAB_ID, windowId: "main", channel: "ch-main" });
    frames.set(`${TAB_ID}:win-1`, { tabId: TAB_ID, windowId: "win-1", channel: "ch-win-1" });

    coordinator.reportTools({
      tabId: TAB_ID,
      windowId: "main",
      channel: "ch-main",
      uiTools: [{ name: "snapshot" }, { name: "act" }],
      appTools: [{ name: "main_tool", description: "Main only" }],
    });
    coordinator.reportTools({
      tabId: TAB_ID,
      windowId: "win-1",
      channel: "ch-win-1",
      uiTools: [{ name: "snapshot" }],
      appTools: [{ name: "win_tool", description: "Window only" }],
    });

    const toolList = coordinator.listToolsForTab(TAB_ID, ["main", "win-1"]);
    expect(toolList.map((w) => w.windowId)).toEqual(["main", "win-1"]);
    expect(toolList[0]!.tools.map((t) => t.name)).toEqual([
      "ui_snapshot",
      "ui_act",
      "ui_navigate",
      "app_main_tool",
    ]);
    expect(toolList[1]!.tools.map((t) => t.name)).toEqual(["ui_snapshot", "app_win_tool"]);

    // Start a live drive on main
    const firstDrive = coordinator.execute({
      tabId: TAB_ID,
      actor: "cli",
      action: "call_tool",
      tool: "app_main_tool",
      args: { x: 1 },
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]!.tool).toBe("main_tool");
    expect(states.at(-1)?.active?.tool).toBe("app_main_tool");

    // Code edits are refused while live drive is active
    expect(coordinator.checkCodeEditAllowed(TAB_ID)).toMatch(/Cannot edit this app's code/i);

    // Concurrent second drive fails immediately with busy lock
    await expect(
      coordinator.execute({
        tabId: TAB_ID,
        actor: "agent:claude",
        action: "snapshot",
      }),
    ).rejects.toMatchObject({ code: "busy" });

    // Stop button aborts the active drive cleanly
    expect(coordinator.stop(TAB_ID)).toBe(true);
    await expect(firstDrive).rejects.toBeInstanceOf(LiveDriveError);
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.driveId).toBe(commands[0]!.driveId);
    expect(states.at(-1)?.active).toBeNull();
    expect(coordinator.checkCodeEditAllowed(TAB_ID)).toBeNull();

    // Closing win-1 removes only win-1 tools
    coordinator.clearFrame(TAB_ID, "ch-win-1", "win-1");
    frames.delete(`${TAB_ID}:win-1`);
    const afterClose = coordinator.listToolsForTab(TAB_ID, ["main"]);
    expect(afterClose).toHaveLength(1);
    expect(afterClose[0]!.windowId).toBe("main");
  });

  test("enforces timeout and 64 KiB output cap", async () => {
    const { frames, coordinator } = createHarness(30);
    frames.set(`${TAB_ID}:main`, { tabId: TAB_ID, windowId: "main", channel: "ch-main" });

    await expect(
      coordinator.execute({
        tabId: TAB_ID,
        actor: "cli",
        action: "snapshot",
      }),
    ).rejects.toMatchObject({ code: "timeout" });

    const huge = { payload: "x".repeat(90_000) };
    const bounded = boundDriveResult(huge) as Record<string, unknown>;
    expect(bounded.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThanOrEqual(65_536);
  });

  test("hub allowlist includes POST /v1/apps", () => {
    expect(artifactRequest("POST", "/v1/apps")).toBe(true);
    expect(artifactRequest("GET", "/v1/apps")).toBe(false);
  });
});

describe("Debug Console live drive trace UI", () => {
  test("renders live drive trace entries in ConsoleUiTab and classifies ui reads vs writes", async () => {
    const onClearTrace = vi.fn();
    const trace: AppLiveDriveTraceEntry[] = mergeDriveTraceEntries(
      [
        {
          driveId: "d1",
          tabId: "t1",
          timestamp: 1_700_000_000_000,
          actor: "cli",
          action: "act",
          tool: "ui_act",
          summary: "press(Save note)",
          windowId: "main",
          status: "running",
          causeId: "drive-111",
        },
      ],
      [
        {
          driveId: "d1",
          tabId: "t1",
          timestamp: 1_700_000_000_000,
          actor: "cli",
          action: "act",
          tool: "ui_act",
          summary: "press(Save note)",
          windowId: "main",
          status: "ok",
          causeId: "drive-111",
          durationMs: 42,
        },
      ],
    );

    render(
      <ConsoleUiTab
        currentScreen="home"
        errors={[]}
        driveTrace={trace}
        onClearErrors={() => {}}
        onClearDriveTrace={onClearTrace}
        onRequestSnapshot={async () => []}
      />,
    );

    const traceSection = screen.getByTestId("console-drive-trace");
    expect(traceSection.textContent).toContain("Live drive trace (1)");
    expect(traceSection.textContent).toContain("CLI agent");
    expect(traceSection.textContent).toContain("ui_act");
    expect(traceSection.textContent).toContain("press(Save note)");
    expect(traceSection.textContent).toContain("drive-111");
    expect(traceSection.textContent).toContain("42 ms");

    fireEvent.click(screen.getByRole("button", { name: /Clear/i }));
    expect(onClearTrace).toHaveBeenCalledTimes(1);

    const { rows, hiddenReadCount } = buildActivityRows(
      [
        {
          id: 2,
          tabId: "t1",
          createdAt: 2000,
          actor: "cli",
          capability: "ui",
          method: "ui_act",
          args: { steps: ["press(Save)"] },
          durationMs: 12,
          status: "ok",
          detail: null,
          causeId: "drive-111",
        },
        {
          id: 1,
          tabId: "t1",
          createdAt: 1000,
          actor: "cli",
          capability: "ui",
          method: "ui_snapshot",
          args: { windowId: "main" },
          durationMs: 5,
          status: "ok",
          detail: null,
          causeId: "drive-000",
        },
      ],
      { kind: "all", actor: "all", capability: "all", showReads: false },
    );
    expect(hiddenReadCount).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entry.method).toBe("ui_act");
  });
});
