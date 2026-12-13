import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { settle } from "@ui-sdk/core/testing";
import { useRef } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { decode } from "@irudd-scope/protocol";
import {
  boundDriveResult,
  LiveDriveCoordinator,
  LiveDriveError,
} from "../../apps/desktop/src/capabilities/live-drive.ts";
import {
  boundDriveResultValue,
  isValidCustomWebMcpName,
  MAX_WEBMCP_REJECTED_TOOLS,
  MAX_WEBMCP_REPORTED_TOOLS,
  normalizeReportedWebMcpTools,
  sanitizeWebMcpInputSchema,
} from "../../apps/desktop/src/capabilities/webmcp-contract.ts";
import {
  getActiveCauseId,
  installWebMcpRegistry,
  runWithCauseId,
  type ModelContextLike,
} from "../../apps/desktop/src/capabilities/webmcp.ts";
import {
  AppCommand,
  ReportAppWebMcpToolsRequest,
  type AppDriveAbortEvent,
  type AppDriveCommandEvent,
  type AppDriveStateEvent,
  type AppEvent,
  type AppLiveDriveTraceEntry,
} from "../../apps/desktop/src/capabilities/contract.ts";
import { ConsoleUiTab } from "../../apps/desktop/src/plugins/app/console-ui-tab.tsx";
import {
  buildActivityRows,
  mergeDriveTraceEntries,
} from "../../apps/desktop/src/plugins/app/debug-console-model.ts";
import { useAppCapabilitiesHost } from "../../apps/desktop/src/plugins/app/frame-host.ts";
import { artifactRequest } from "@irudd-scope/protocol/remote";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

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

  function createHarness(timeoutMs = 5_000, maxTimeoutMs = 300_000) {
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
      maxTimeoutMs,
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

  test("pauses the 30s execution timeout during pending confirmation and resumes afterward with a 5-minute outer cap", async () => {
    vi.useFakeTimers();
    const { frames, commands, coordinator } = createHarness(30_000, 300_000);
    frames.set(`${TAB_ID}:main`, { tabId: TAB_ID, windowId: "main", channel: "ch-main" });

    const drivePromise = coordinator.execute({
      tabId: TAB_ID,
      actor: "cli",
      action: "snapshot",
    });
    const driveOutcome = drivePromise.then(
      () => null,
      (error: unknown) => error,
    );
    const driveId = commands[0]!.driveId;

    // 10s of active execution pass (20s remain), then confirmation opens.
    await vi.advanceTimersByTimeAsync(10_000);
    coordinator.setConfirmPending({
      tabId: TAB_ID,
      driveId,
      channel: "ch-main",
      pending: true,
    });

    // 60s pass while the person reads the prompt (well past 30s) -> drive stays alive.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(coordinator.activeForTab(TAB_ID)?.driveId).toBe(driveId);

    // Confirmation closes -> remaining 20s resume.
    coordinator.setConfirmPending({
      tabId: TAB_ID,
      driveId,
      channel: "ch-main",
      pending: false,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(coordinator.activeForTab(TAB_ID)?.driveId).toBe(driveId);

    // Remaining budget expires after 5 more seconds.
    await vi.advanceTimersByTimeAsync(6_000);
    const err = await driveOutcome;
    expect(err).toMatchObject({ code: "timeout" });

    // Outer 5-minute cap still aborts even if confirmation never closes.
    const cappedPromise = coordinator.execute({
      tabId: TAB_ID,
      actor: "cli",
      action: "snapshot",
    });
    const cappedOutcome = cappedPromise.then(
      () => null,
      (error: unknown) => error,
    );
    coordinator.setConfirmPending({
      tabId: TAB_ID,
      driveId: commands[1]!.driveId,
      channel: "ch-main",
      pending: true,
    });
    await vi.advanceTimersByTimeAsync(299_000);
    expect(coordinator.activeForTab(TAB_ID)?.driveId).toBe(commands[1]!.driveId);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await cappedOutcome).toMatchObject({ code: "timeout" });
  });

  test("rejects caller even if IPC send throws on abort and skips trace append after clearTab", async () => {
    const frames = new Map<string, { tabId: string; windowId: string; channel: string }>([
      [`${TAB_ID}:main`, { tabId: TAB_ID, windowId: "main", channel: "ch-main" }],
    ]);
    const traces: AppLiveDriveTraceEntry[] = [];
    const coordinator = new LiveDriveCoordinator({
      findFrame: (tabId, windowId) => frames.get(`${tabId}:${windowId}`),
      sendCommand: () => {},
      sendAbort: () => {
        throw new Error("window destroyed");
      },
      sendState: (event) => {
        if (event.active === null) throw new Error("window destroyed");
      },
      sendTrace: (entry) => traces.push(entry),
      recordLog: async () => {},
      timeoutMs: 5_000,
    });

    const first = coordinator.execute({
      tabId: TAB_ID,
      actor: "cli",
      action: "snapshot",
    });
    expect(coordinator.stop(TAB_ID)).toBe(true);
    await expect(first).rejects.toMatchObject({ code: "stopped" });

    // clearTab aborts active drive without re-populating traces after deletion.
    traces.length = 0;
    const second = coordinator.execute({
      tabId: TAB_ID,
      actor: "cli",
      action: "snapshot",
    });
    expect(traces).toHaveLength(1);
    coordinator.clearTab(TAB_ID);
    await expect(second).rejects.toMatchObject({ code: "stopped" });
    await Promise.resolve();
    expect(coordinator.readTrace(TAB_ID)).toEqual([]);
    expect(traces).toHaveLength(1);
  });

  test("bounds oversized drive results (ASCII, escapes, emoji) and WebMCP reports/schemas", () => {
    for (const payload of [
      { payload: "x".repeat(90_000) },
      { payload: '"\\\n\t'.repeat(30_000) },
      { payload: "🚀🔥".repeat(25_000) },
      { payload: "日本語テスト".repeat(15_000) },
    ]) {
      const bounded = boundDriveResultValue(payload, 4_096) as Record<string, unknown>;
      expect(bounded.truncated).toBe(true);
      const serialized = JSON.stringify(bounded);
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(4_096);
      // Preview never ends on an unpaired high surrogate.
      const preview = String(bounded.preview);
      const beforeEllipsis = preview.charCodeAt(preview.length - 2);
      expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false);
    }

    // Raw oversized schema is rejected before walking, and rejected list is capped at 32.
    expect(
      sanitizeWebMcpInputSchema({
        type: "object",
        properties: { huge: { type: "string", description: "a".repeat(10_000) } },
      }),
    ).toBeNull();

    const manyBad = Array.from({ length: 100 }, (_, i) => ({
      name: `bad name ${i}!`,
      description: "invalid",
    }));
    const normalized = normalizeReportedWebMcpTools({ appTools: manyBad });
    expect(normalized.appTools).toEqual([]);
    expect(normalized.rejected).toHaveLength(MAX_WEBMCP_REJECTED_TOOLS);

    // Both ReportAppWebMcpToolsRequest and AppCommand ("webmcp-tools") enforce the max array cap (64).
    const tooMany = Array.from({ length: MAX_WEBMCP_REPORTED_TOOLS + 1 }, (_, i) => ({
      name: `tool_${i}`,
    }));
    expect(() =>
      decode(ReportAppWebMcpToolsRequest, {
        tabId: TAB_ID,
        channel: "ch-main",
        uiTools: [],
        appTools: tooMany,
      }),
    ).toThrow();
    expect(() =>
      decode(AppCommand, {
        action: "webmcp-tools",
        tabId: TAB_ID,
        channel: "ch-main",
        uiTools: [],
        appTools: tooMany,
      }),
    ).toThrow();
  });
});

describe("useAppCapabilitiesHost drive confirmation gating and payload bounds", () => {
  test("drops unsolicited or mismatched scope:drive-confirm, truncates prompt text, caps queue at 20, and notifies confirm state", async () => {
    const tabId = "00000000-0000-4000-8000-000000000077";
    const mainChannel = "chan-drive-confirm";
    const fakeFrameWindow = { postMessage: vi.fn() };
    let emitAppEvent: ((event: AppEvent) => void) | undefined;
    const emitDriveState = (event: AppDriveStateEvent) =>
      emitAppEvent?.({ type: "drive-state", ...event });
    const confirmStateCalls: unknown[] = [];
    const reportToolsCalls: Array<{ uiTools: unknown[]; appTools: unknown[] }> = [];
    const driveResultCalls: Array<{ ok: boolean; result?: unknown; error?: string }> = [];

    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn(async (cmd: AppCommand) => {
            switch (cmd.action) {
              case "capabilities-read":
                return {
                  tabId,
                  grants: {
                    "external-links": { enabled: true, config: {}, updatedAt: null },
                    windows: { enabled: true, config: {}, updatedAt: null },
                    vfs: { enabled: false, config: {}, updatedAt: null },
                    "github-workspace": { enabled: false, config: {}, updatedAt: null },
                  },
                };
              case "drive-trace-read":
                return [];
              case "webmcp-tools":
                reportToolsCalls.push({
                  uiTools: [...cmd.uiTools],
                  appTools: [...cmd.appTools],
                });
                return undefined;
              case "drive-result":
                driveResultCalls.push({
                  ok: cmd.ok,
                  ...(cmd.result !== undefined ? { result: cmd.result } : {}),
                  ...(cmd.error !== undefined ? { error: cmd.error } : {}),
                });
                return undefined;
              case "drive-confirm-state": {
                const { action: _action, ...rest } = cmd;
                confirmStateCalls.push(rest);
                return undefined;
              }
              default:
                return undefined;
            }
          }),
          onEvent: vi.fn((cb: (event: AppEvent) => void) => {
            emitAppEvent = cb;
            return () => {};
          }),
          invokeCapability: vi.fn(),
        },
      },
    });

    let latestHost: ReturnType<typeof useAppCapabilitiesHost> | undefined;
    function DriveHostHarness() {
      const frameRef = useRef<HTMLIFrameElement | null>(null);
      const host = useAppCapabilitiesHost({ tabId, mainFrame: frameRef, mainChannel });
      latestHost = host;
      return (
        <div>
          <iframe
            ref={(el) => {
              if (el) {
                Object.defineProperty(el, "contentWindow", {
                  configurable: true,
                  value: fakeFrameWindow,
                });
              }
              frameRef.current = el;
            }}
            title="Drive test frame"
          />
          {host.driveConfirmation && (
            <div data-testid="drive-confirm-text">{host.driveConfirmation.confirm}</div>
          )}
        </div>
      );
    }

    render(<DriveHostHarness />);
    await act(settle);

    const postFromFrame = (data: Record<string, unknown>) => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { ...data, channel: mainChannel },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
    };

    // 1. Unsolicited scope:drive-confirm with NO active drive is dropped.
    await act(async () => {
      postFromFrame({
        type: "scope:drive-confirm",
        id: "unsolicited-1",
        driveId: "fake-drive",
        confirm: "Fake confirmation banner",
      });
      await settle();
    });
    expect(screen.queryByTestId("drive-confirm-text")).toBeNull();
    expect(confirmStateCalls).toEqual([]);

    // 2. Start a drive on window "win-2" -> main frame confirm is dropped (window mismatch).
    await act(async () => {
      emitDriveState?.({
        tabId,
        active: {
          driveId: "drive-active-1",
          actor: "cli",
          action: "act",
          tool: "ui_act",
          windowId: "win-2",
          causeId: "drive-c1",
          startedAt: Date.now(),
        },
      });
      await settle();
      postFromFrame({
        type: "scope:drive-confirm",
        id: "wrong-win",
        driveId: "drive-active-1",
        confirm: "Wrong window",
      });
      await settle();
    });
    expect(screen.queryByTestId("drive-confirm-text")).toBeNull();

    // 3. Start a drive on "main" -> wrong driveId is dropped.
    await act(async () => {
      emitDriveState?.({
        tabId,
        active: {
          driveId: "drive-active-2",
          actor: "cli",
          action: "act",
          tool: "ui_act",
          windowId: "main",
          causeId: "drive-c2",
          startedAt: Date.now(),
        },
      });
      await settle();
      postFromFrame({
        type: "scope:drive-confirm",
        id: "wrong-drive",
        driveId: "drive-other",
        confirm: "Wrong drive",
      });
      await settle();
    });
    expect(screen.queryByTestId("drive-confirm-text")).toBeNull();

    // 4. Matching active drive & window: prompt text > 300 chars is truncated, queue capped at 20,
    // and main is notified pending:true then pending:false when drained.
    await act(async () => {
      for (let i = 0; i < 25; i++) {
        postFromFrame({
          type: "scope:drive-confirm",
          id: `confirm-${i}`,
          driveId: "drive-active-2",
          confirm: i === 0 ? "A".repeat(450) : `Prompt ${i}`,
        });
      }
      await settle();
    });
    expect(confirmStateCalls).toEqual([
      { tabId, driveId: "drive-active-2", channel: mainChannel, pending: true },
    ]);
    const firstText = screen.getByTestId("drive-confirm-text").textContent ?? "";
    expect(firstText.length).toBe(300);
    expect(firstText.endsWith("…")).toBe(true);

    // Drain all queued items and confirm exactly 20 were queued.
    let resolvedCount = 0;
    while (latestHost?.driveConfirmation) {
      const id = latestHost.driveConfirmation.id;
      await act(async () => {
        latestHost!.resolveDriveConfirmation(id, false);
        await settle();
      });
      resolvedCount += 1;
    }
    expect(resolvedCount).toBe(20);
    expect(confirmStateCalls).toEqual([
      { tabId, driveId: "drive-active-2", channel: mainChannel, pending: true },
      { tabId, driveId: "drive-active-2", channel: mainChannel, pending: false },
    ]);

    // 5. scope:webmcp-tools caps arrays at 64 and scope:drive-result bounds oversized results before IPC.
    await act(async () => {
      postFromFrame({
        type: "scope:webmcp-tools",
        uiTools: Array.from({ length: 80 }, (_, i) => ({ name: `ui_${i}` })),
        appTools: Array.from({ length: 80 }, (_, i) => ({ name: `app_${i}` })),
      });
      postFromFrame({
        type: "scope:drive-result",
        driveId: "drive-active-2",
        ok: true,
        result: { big: "z".repeat(90_000) },
      });
      await settle();
    });
    expect(reportToolsCalls.at(-1)?.uiTools).toHaveLength(MAX_WEBMCP_REPORTED_TOOLS);
    expect(reportToolsCalls.at(-1)?.appTools).toHaveLength(MAX_WEBMCP_REPORTED_TOOLS);
    expect((driveResultCalls.at(-1)?.result as { truncated?: boolean })?.truncated).toBe(true);
  });
});

describe("runtime.ts synthetic confirmation trust check", () => {
  test("ignores untrusted synthetic scope:drive-confirm-result MessageEvents", async () => {
    vi.resetModules();
    const meta = document.createElement("meta");
    meta.name = "scope-channel";
    meta.content = "nonce-confirm-trust";
    document.head.append(meta);

    const posted: Record<string, unknown>[] = [];
    const fakeParent = {
      postMessage: vi.fn((msg: Record<string, unknown>) => {
        posted.push(msg);
      }),
    };
    const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", { configurable: true, value: fakeParent });

    const wrapper = document.createElement("ui-button");
    wrapper.setAttribute("data-agent-confirm", "Deletes everything");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Dangerous action";
    btn.setAttribute("data-agent-confirm", "Deletes everything");
    const clicked = vi.fn();
    btn.addEventListener("click", clicked);
    wrapper.append(btn);
    document.body.append(wrapper);

    try {
      await import("../../apps/desktop/src/prototype/ui-sdk/web.ts");
      await import("../../apps/desktop/src/prototype/ui-sdk/runtime.ts");
      const { ensureFrameWebMcpRegistry } =
        await import("../../apps/desktop/src/capabilities/webmcp.ts");
      const webmcp = ensureFrameWebMcpRegistry();

      const ac = new AbortController();
      const actPromise = webmcp.executeUiTool(
        "act",
        { steps: [{ ref: "Dangerous action", action: "press" }] },
        { signal: ac.signal },
      );

      await act(settle);
      const confirmMsg = posted.find((msg) => msg.type === "scope:drive-confirm");
      expect(confirmMsg).toBeDefined();

      // App JS tries to forge a synthetic MessageEvent approving its own confirmation.
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:drive-confirm-result",
            channel: "nonce-confirm-trust",
            id: confirmMsg!.id,
            allow: true,
          },
          source: fakeParent as unknown as MessageEventSource,
        }),
      );
      await act(settle);

      // The synthetic event must be ignored so the dangerous button is never clicked.
      expect(clicked).not.toHaveBeenCalled();

      // Aborting cleanly cancels the pending confirmation.
      ac.abort();
      await actPromise;
      expect(clicked).not.toHaveBeenCalled();
    } finally {
      wrapper.remove();
      meta.remove();
      if (originalParent) Object.defineProperty(window, "parent", originalParent);
    }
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
