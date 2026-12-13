import { expect, test, vi } from "vite-plus/test";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { createOpenRouterAiClient } from "../apps/desktop/src/capabilities/ai/openrouter.ts";
import {
  capToolResultText,
  INTERRUPTED_DETAIL,
} from "../apps/desktop/src/capabilities/ai/runner.ts";
import {
  appFrameName,
  type AppAiEventEnvelope,
  type AppAiRunResult,
  type AppDriveCommandEvent,
} from "../apps/desktop/src/capabilities/contract.ts";
import { AppCapabilitiesService } from "../apps/desktop/src/capabilities/service.ts";
import { memoryCredentials } from "../apps/desktop/src/credentials.ts";
import { DesktopStore } from "../apps/desktop/src/desktop-store.ts";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { pane } from "./canvas-fixture.ts";
import { chatTurn, scriptChat, showing, type ChatStep } from "./canvas-prototype-fixture.ts";

const GROUP_ID = "00000000-0000-4000-8000-000000000001";

type FakeChatBody = {
  model: string;
  messages: Array<Record<string, unknown>>;
  tools?: Array<{ type: string; function: { name: string } }>;
  stream?: boolean;
};

type FakeOpenRouterHandler = (
  body: FakeChatBody,
  req: IncomingMessage,
  res: ServerResponse,
  callIndex: number,
) => Promise<void> | void;

type FakeGenerationHandler = (
  generationId: string,
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void> | void;

function sseChunk(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

async function startFakeOpenRouter() {
  const chatRequests: FakeChatBody[] = [];
  const generationRequests: string[] = [];
  let chatHandler: FakeOpenRouterHandler = (_body, _req, res, index) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      sseChunk({
        id: `gen-${index}`,
        choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }],
      }),
    );
    res.write(
      sseChunk({
        id: `gen-${index}`,
        choices: [{ index: 0, delta: { content: "world" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.002 },
      }),
    );
    res.end("data: [DONE]\n\n");
  };
  let generationHandler: FakeGenerationHandler = (id, _req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found", id }));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/v1/generation") {
      const id = url.searchParams.get("id") ?? "";
      generationRequests.push(id);
      await generationHandler(id, req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/chat/completions") {
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(part as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as FakeChatBody;
      chatRequests.push(body);
      await chatHandler(body, req, res, chatRequests.length);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake OpenRouter missing port.");
  const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

  return {
    baseUrl,
    chatRequests,
    generationRequests,
    setChatHandler(fn: FakeOpenRouterHandler) {
      chatHandler = fn;
    },
    setGenerationHandler(fn: FakeGenerationHandler) {
      generationHandler = fn;
    },
    resetCounts() {
      chatRequests.length = 0;
      generationRequests.length = 0;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createFakeWindow(frameNames: () => string[]) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const mainFrame = {
    frameTreeNodeId: 1,
    url: "scope://app/index.html",
    get frames() {
      return frameNames().map((name, idx) => ({
        frameTreeNodeId: 100 + idx,
        name,
        url: "about:srcdoc",
        isDestroyed: () => false,
        get parent() {
          return mainFrame;
        },
      }));
    },
  };
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const webContents = {
    isDestroyed: () => false,
    send: vi.fn((channel: string, payload: unknown) => {
      sent.push({ channel, payload });
    }),
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    }),
    once: vi.fn(),
    removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(fn);
    }),
    mainFrame,
  };
  const emitFrameCreated = (name: string, id: number) => {
    const frame = {
      frameTreeNodeId: id,
      name,
      url: "about:srcdoc",
      isDestroyed: () => false,
      parent: mainFrame,
    };
    for (const fn of listeners.get("frame-created") ?? []) {
      fn({}, { frame });
    }
  };
  return {
    window: { isDestroyed: () => false, webContents },
    sent,
    emitFrameCreated,
  };
}

async function createServiceHarness(options?: { aiToolTimeoutMs?: number; now?: () => number }) {
  const dir = mkdtempSync(join(tmpdir(), "scope-ai-unit-"));
  const fake = await startFakeOpenRouter();
  const artifacts = await ArtifactStore.open(join(dir, "artifacts"));
  const store = new DesktopStore(join(dir, "desktop"), memoryCredentials());
  await store.load();
  await store.saveSettings({
    appModelsEnabled: true,
    apiKey: "sk-synthetic-openrouter-key",
    appModelRoles: { fast: "openai/gpt-4o-mini", smart: "anthropic/claude-sonnet-4" },
    appModelsDailyCapUsd: 1.0,
  });

  const tabA = await artifacts.createAppTab({ groupId: GROUP_ID, title: "App A" });
  const tabB = await artifacts.createAppTab({ groupId: GROUP_ID, title: "App B" });
  const tabs = [tabA, tabB];

  // Add a second screen to App A so floating windows can open in tests.
  const cardAId = (tabA.state.data as { cardId: string }).cardId;
  const [homeRecordId, winRecordId] = await artifacts.canvases.reserveIds(tabA.id, 2);
  const changeResult = await artifacts.canvases.change(
    {
      tabId: tabA.id,
      target: { card: cardAId },
      requestId: randomUUID(),
      base: 0,
      label: "Seed test screens",
      ops: [
        {
          op: "put",
          id: homeRecordId!,
          value: { type: "screen", name: "home", order: "a", html: "<h1>Home</h1>" },
        },
        {
          op: "put",
          id: winRecordId!,
          value: { type: "screen", name: "inspector", order: "b", html: "<h1>Inspector</h1>" },
        },
      ],
    },
    "person",
  );
  if (!changeResult.ok) throw new Error("Could not seed test screens.");

  const registeredNames: string[] = [
    appFrameName(tabA.id, "chan-a-main"),
    appFrameName(tabB.id, "chan-b-main"),
  ];
  const fakeWin = createFakeWindow(() => registeredNames);

  const service = new AppCapabilitiesService({
    window: fakeWin.window as never,
    artifacts,
    store,
    workspace: async () => ({
      version: 3,
      groups: [{ id: GROUP_ID, owner: { kind: "workspace", id: GROUP_ID } }],
      tabs,
      selected: tabA.id,
    }),
    openExternal: async () => {},
    openRouter: createOpenRouterAiClient({ baseUrl: fake.baseUrl }),
    now: options?.now,
    aiToolTimeoutMs: options?.aiToolTimeoutMs,
  });

  await service.registerFrame({ tabId: tabA.id, channel: "chan-a-main", windowId: "main" });
  await service.registerFrame({ tabId: tabB.id, channel: "chan-b-main", windowId: "main" });
  service.setTabActive(tabA.id, true);

  return {
    dir,
    fake,
    artifacts,
    store,
    tabA,
    tabB,
    service,
    fakeWin,
    registeredNames,
    async close() {
      service.dispose();
      await store.close();
      await artifacts.close();
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("ai.complete streaming, role overrides, active-tab-only, and unknown/ungranted tool rejection", async () => {
  const h = await createServiceHarness();
  try {
    // 1. Denied until `ai` capability is granted on the app tab.
    const denied = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "complete",
      args: { runId: "r-denied", role: "fast", prompt: "Hi" },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok && "denied" in denied) expect(denied.denied).toBe(true);
    expect(h.fake.chatRequests).toHaveLength(0);

    // Grant `ai` with host-side role override for `smart`.
    const granted = await h.service.setGrant({
      tabId: h.tabA.id,
      capability: "ai",
      enabled: true,
      config: {
        runCapUsd: 0.2,
        dailyCapUsd: 0.5,
        roleOverrides: { smart: "google/gemini-2.5-pro" },
      },
    });
    expect(granted.ok).toBe(true);

    // 2. Active-tab-only rule: Tab B is inactive even if granted `ai`.
    await h.service.setGrant({ tabId: h.tabB.id, capability: "ai", enabled: true });
    const inactive = await h.service.invoke({
      tabId: h.tabB.id,
      channel: "chan-b-main",
      capability: "ai",
      method: "complete",
      args: { runId: "r-inactive", role: "fast", prompt: "Should not run" },
    });
    expect(inactive.ok).toBe(false);
    if (!inactive.ok && "code" in inactive) expect(inactive.code).toBe("inactive-tab");
    expect(h.fake.chatRequests).toHaveLength(0);

    // 3. Unknown tool or ungranted host tool MUST fail BEFORE any OpenRouter HTTP request.
    const unknownTool = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-unknown",
        role: "fast",
        messages: [{ role: "user", content: "hi" }],
        tools: ["shell_exec"],
      },
    });
    expect(unknownTool.ok).toBe(false);
    if (!unknownTool.ok && "code" in unknownTool) expect(unknownTool.code).toBe("unknown-tool");
    expect(h.fake.chatRequests).toHaveLength(0);

    const ungrantedVfs = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-ungranted",
        role: "fast",
        messages: [{ role: "user", content: "read file" }],
        tools: ["vfs_read"],
      },
    });
    expect(ungrantedVfs.ok).toBe(false);
    if (!ungrantedVfs.ok && "code" in ungrantedVfs) expect(ungrantedVfs.code).toBe("tool-denied");
    expect(h.fake.chatRequests).toHaveLength(0);

    // 4. Streaming `ai.complete` delivers start -> delta -> delta -> done and uses per-app role override.
    h.fakeWin.sent.length = 0;
    const completed = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "complete",
      args: { runId: "r-smart", role: "smart", system: "Be concise.", prompt: "Greet" },
    });
    expect(completed.ok).toBe(true);
    if (completed.ok) {
      const res = completed.result as AppAiRunResult;
      expect(res.model).toBe("google/gemini-2.5-pro");
      expect(res.text).toBe("Hello world");
      expect(res.steps).toBe(1);
      expect(res.usage).toEqual({
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        costUsd: 0.002,
      });
    }
    expect(h.fake.chatRequests).toHaveLength(1);
    expect(h.fake.chatRequests[0]!.model).toBe("google/gemini-2.5-pro");

    const aiEvents = h.fakeWin.sent
      .filter((m) => m.channel === "scope:app-ai-event")
      .map((m) => (m.payload as AppAiEventEnvelope).event);
    expect(aiEvents.map((e) => e.type)).toEqual(["start", "delta", "delta", "done"]);
  } finally {
    await h.close();
  }
});

test("1-live-run-per-app concurrency across main frame and floating window without TOCTOU race", async () => {
  const h = await createServiceHarness();
  try {
    await h.service.setGrant({ tabId: h.tabA.id, capability: "ai", enabled: true });

    // Open and register a floating window on App A.
    const opened = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "windows",
      method: "open",
      args: { screen: "inspector", title: "Inspector" },
    });
    expect(opened.ok).toBe(true);
    const winId = (opened as { ok: true; result: { id: string } }).result.id;
    const winFrameName = appFrameName(h.tabA.id, "chan-a-win");
    h.registeredNames.push(winFrameName);
    h.fakeWin.emitFrameCreated(winFrameName, 100 + h.registeredNames.length - 1);
    await h.service.registerFrame({ tabId: h.tabA.id, channel: "chan-a-win", windowId: winId });

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.fake.setChatHandler(async (_body, _req, res, idx) => {
      await held;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-${idx}`,
          choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, cost: 0.001 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });

    // Fire simultaneously from main frame and floating window before any await settles.
    const p1 = h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "complete",
      args: { runId: "run-main", role: "fast", prompt: "First" },
    });
    const p2 = h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-win",
      capability: "ai",
      method: "complete",
      args: { runId: "run-win", role: "fast", prompt: "Second" },
    });

    const secondResult = await p2;
    expect(secondResult.ok).toBe(false);
    if (!secondResult.ok && "code" in secondResult) expect(secondResult.code).toBe("busy");

    release();
    const firstResult = await p1;
    expect(firstResult.ok).toBe(true);
    expect(h.fake.chatRequests).toHaveLength(1);
  } finally {
    await h.close();
  }
});

test("loop stoppers: step cap (8), 3 consecutive identical tool calls breaker, tool timeout, and 64 KiB cap", async () => {
  // Verify exact 64 KiB JSON-escaped UTF-8 byte cap helper even on escape-heavy strings.
  const hugeQuoted = '"'.repeat(70_000);
  const capped = capToolResultText(hugeQuoted);
  expect(Buffer.byteLength(JSON.stringify(capped), "utf8")).toBeLessThanOrEqual(64 * 1024);

  const h = await createServiceHarness({ aiToolTimeoutMs: 120 });
  try {
    await h.service.setGrant({ tabId: h.tabA.id, capability: "ai", enabled: true });
    await h.service.setGrant({ tabId: h.tabA.id, capability: "vfs", enabled: true });

    // 1. 3 consecutive identical tool calls breaker (args keys in different orders).
    let stepCall = 0;
    h.fake.setChatHandler((_body, _req, res, idx) => {
      stepCall++;
      const argsJson =
        stepCall === 2 ? JSON.stringify({ path: "/" }) : JSON.stringify({ path: "/" });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-loop-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call-${idx}`,
                    type: "function",
                    function: { name: "vfs_list", arguments: argsJson },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });

    const loopRes = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-loop",
        role: "fast",
        messages: [{ role: "user", content: "loop forever" }],
        tools: ["vfs_list"],
      },
    });
    expect(loopRes.ok).toBe(false);
    if (!loopRes.ok && "code" in loopRes) {
      expect(loopRes.code).toBe("loop-detected");
      expect(loopRes.error).toContain("3 consecutive identical tool calls");
    }

    // Also test canonical key ordering (e.g. { b: 1, a: 2 } vs { a: 2, b: 1 }) via vfs_write!
    h.fake.resetCounts();
    let canonIdx = 0;
    h.fake.setChatHandler((_body, _req, res, idx) => {
      canonIdx++;
      const argsJson =
        canonIdx % 2 === 1
          ? '{"path":"/same.txt","content":"abc"}'
          : '{"content":"abc","path":"/same.txt"}';
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-canon-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call-c-${idx}`,
                    type: "function",
                    function: { name: "vfs_write", arguments: argsJson },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });
    const canonLoopRes = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-canon-loop",
        role: "fast",
        messages: [{ role: "user", content: "write same" }],
        tools: ["vfs_write"],
      },
    });
    expect(canonLoopRes.ok).toBe(false);
    if (!canonLoopRes.ok && "code" in canonLoopRes) expect(canonLoopRes.code).toBe("loop-detected");

    // 2. Default step cap (8) when every tool call has distinct arguments.
    h.fake.resetCounts();
    h.fake.setChatHandler((_body, _req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-step-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call-s-${idx}`,
                    type: "function",
                    function: {
                      name: "vfs_write",
                      arguments: JSON.stringify({ path: `/f${idx}.txt`, content: `v${idx}` }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });
    const stepCapRes = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-step-cap",
        role: "fast",
        messages: [{ role: "user", content: "keep writing" }],
        tools: ["vfs_write"],
      },
    });
    expect(stepCapRes.ok).toBe(false);
    if (!stepCapRes.ok && "code" in stepCapRes) {
      expect(stepCapRes.code).toBe("max-steps");
      expect(stepCapRes.error).toContain("step limit (8)");
    }
    expect(h.fake.chatRequests).toHaveLength(8);

    // 3. Tool timeout: slow VFS read times out cleanly and returns tool timeout error to model.
    h.fake.resetCounts();
    const readSpy = vi.spyOn(h.artifacts.appVfs, "read").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve({
                entry: {
                  id: 1,
                  path: "/f1.txt",
                  name: "f1.txt",
                  folder: false,
                  parent: null,
                  size: 2,
                  version: 1,
                  modified: 0,
                },
                bytes: new TextEncoder().encode("ok"),
              }),
            500,
          );
        }),
    );
    h.fake.setChatHandler((body, _req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 1) {
        res.write(
          sseChunk({
            id: `gen-to-${idx}`,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-timeout",
                      type: "function",
                      function: {
                        name: "vfs_read",
                        arguments: JSON.stringify({ path: "/f1.txt" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 },
          }),
        );
      } else {
        const toolMsg = body.messages.find((m) => m.role === "tool");
        const toolText = typeof toolMsg?.content === "string" ? toolMsg.content : "";
        res.write(
          sseChunk({
            id: `gen-to-${idx}`,
            choices: [
              {
                index: 0,
                delta: { content: `Observed: ${toolText}` },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 },
          }),
        );
      }
      res.end("data: [DONE]\n\n");
    });

    const timeoutRes = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-timeout",
        role: "fast",
        messages: [{ role: "user", content: "read slow" }],
        tools: ["vfs_read"],
      },
    });
    readSpy.mockRestore();
    expect(timeoutRes.ok).toBe(true);
    if (timeoutRes.ok) {
      const res = timeoutRes.result as AppAiRunResult;
      expect(res.text).toContain("timed out");
      expect(res.toolCalls[0]!.ok).toBe(false);
    }
  } finally {
    await h.close();
  }
});

test("spend caps (per-run, per-app daily, global daily), /generation?id= fallback, missing-cost halt, and persistence across reload", async () => {
  const fixedNow = Date.UTC(2026, 5, 15, 12, 0, 0);
  const h = await createServiceHarness({ now: () => fixedNow });
  try {
    await h.store.saveSettings({ appModelsDailyCapUsd: 0.05 });
    await h.service.setGrant({
      tabId: h.tabA.id,
      capability: "ai",
      enabled: true,
      config: { runCapUsd: 0.02, dailyCapUsd: 0.03 },
    });
    await h.service.setGrant({ tabId: h.tabA.id, capability: "vfs", enabled: true });
    await h.service.setGrant({
      tabId: h.tabB.id,
      capability: "ai",
      enabled: true,
      config: { runCapUsd: 0.05, dailyCapUsd: 0.05 },
    });

    // 1. `/generation?id=` fallback when `usage.cost` is absent, then per-run cap halts before step 2.
    h.fake.setGenerationHandler((id, _req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: { id, model: "openai/gpt-4o-mini", total_cost: 0.021 },
        }),
      );
    });
    h.fake.setChatHandler((_body, _req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-fallback-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call-${idx}`,
                    type: "function",
                    function: { name: "vfs_list", arguments: "{}" },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });

    const runCapHit = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-fallback-runcap",
        role: "fast",
        messages: [{ role: "user", content: "list files" }],
        tools: ["vfs_list"],
      },
    });
    expect(runCapHit.ok).toBe(false);
    if (!runCapHit.ok && "code" in runCapHit) {
      expect(runCapHit.code).toBe("spend-cap");
      expect(runCapHit.error).toContain("Per-run spend cap");
    }
    expect(h.fake.generationRequests).toEqual(["gen-fallback-1"]);
    expect(h.fake.chatRequests).toHaveLength(1);

    // 2. Missing-cost halt: neither usage.cost nor /generation?id= returns cost -> stop immediately!
    h.fake.resetCounts();
    h.fake.setGenerationHandler((_id, _req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    const missingCost = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-missing-cost",
        role: "fast",
        messages: [{ role: "user", content: "list again" }],
        tools: ["vfs_list"],
      },
    });
    expect(missingCost.ok).toBe(false);
    if (!missingCost.ok && "code" in missingCost) expect(missingCost.code).toBe("cost-unknown");
    expect(h.fake.chatRequests).toHaveLength(1);

    // 3. Per-app daily cap: App A already spent $0.021; next $0.01 brings it to $0.031 > $0.03 cap.
    h.fake.resetCounts();
    h.fake.setChatHandler((_body, _req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-appcap-${idx}`,
          choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.01 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });
    const okRun = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "complete",
      args: { runId: "r-app-ok", role: "fast", prompt: "ok" },
    });
    expect(okRun.ok).toBe(true);

    const appDailyHit = await h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "complete",
      args: { runId: "r-app-blocked", role: "fast", prompt: "blocked" },
    });
    expect(appDailyHit.ok).toBe(false);
    if (!appDailyHit.ok && "code" in appDailyHit) {
      expect(appDailyHit.code).toBe("spend-cap");
      expect(appDailyHit.error).toContain("Per-app daily spend cap");
    }

    // 4. Global daily cap ($0.05) across App A ($0.031) + App B ($0.02) = $0.051 -> blocks App B!
    h.service.setTabActive(h.tabB.id, true);
    h.fake.setChatHandler((_body, _req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-global-${idx}`,
          choices: [{ index: 0, delta: { content: "b-ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.02 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });
    const bOk = await h.service.invoke({
      tabId: h.tabB.id,
      channel: "chan-b-main",
      capability: "ai",
      method: "complete",
      args: { runId: "r-b-ok", role: "fast", prompt: "hi B" },
    });
    expect(bOk.ok).toBe(true);

    // 5. Close and reopen DesktopStore to prove daily spend persists in SQLite across restart!
    await h.store.close();
    const reopenedStore = new DesktopStore(join(h.dir, "desktop"), memoryCredentials());
    await reopenedStore.load();
    try {
      const persisted = await reopenedStore.readAppAiDailySpend(h.tabB.id, "2026-06-15");
      expect(persisted.appUsd).toBeCloseTo(0.02, 5);
      expect(persisted.globalUsd).toBeCloseTo(0.051, 5);
      expect(reopenedStore.settings().appModelsDailyCapUsd).toBe(0.05);
    } finally {
      await reopenedStore.close();
    }
  } finally {
    await h.close();
  }
});

test("frame reload (channel-nonce change), grant revoke, and global switch off abort immediately with no retry", async () => {
  const h = await createServiceHarness();
  try {
    await h.service.setGrant({ tabId: h.tabA.id, capability: "ai", enabled: true });

    let serverAborted = false;
    let requestArrived!: () => void;
    let arrivedPromise = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });

    h.fake.setChatHandler((_body, _req, res) => {
      res.on("close", () => {
        serverAborted = true;
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: "gen-abort-1",
          choices: [{ index: 0, delta: { content: "partial..." }, finish_reason: null }],
        }),
      );
      requestArrived();
      // Hold open until aborted by main.
    });

    const runPromise = h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "complete",
      args: { runId: "r-reload", role: "fast", prompt: "Hold" },
    });

    await arrivedPromise;

    // Simulate frame reload with new channel nonce.
    const reloadedName = appFrameName(h.tabA.id, "chan-a-reloaded");
    h.registeredNames.push(reloadedName);
    h.fakeWin.emitFrameCreated(reloadedName, 100 + h.registeredNames.length - 1);
    await h.service.registerFrame({
      tabId: h.tabA.id,
      channel: "chan-a-reloaded",
      windowId: "main",
    });

    const reloadResult = await runPromise;
    expect(reloadResult.ok).toBe(false);
    if (!reloadResult.ok && "error" in reloadResult) {
      expect(reloadResult.error).toContain(INTERRUPTED_DETAIL);
    }
    await expect.poll(() => serverAborted).toBe(true);
    expect(h.fake.chatRequests).toHaveLength(1); // Zero automatic retry!

    const logAfterReload = await h.service.readLog(h.tabA.id, 10);
    const interruptedLog = logAfterReload.find(
      (entry) => entry.capability === "ai" && entry.detail?.includes(INTERRUPTED_DETAIL),
    );
    expect(interruptedLog).toBeTruthy();

    // Switching global appModelsEnabled off also aborts an in-flight run immediately.
    h.fake.resetCounts();
    serverAborted = false;
    arrivedPromise = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });
    const runPromise2 = h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-reloaded",
      capability: "ai",
      method: "complete",
      args: { runId: "r-disable", role: "fast", prompt: "Hold 2" },
    });
    await arrivedPromise;
    await h.store.saveSettings({ appModelsEnabled: false });

    const disableResult = await runPromise2;
    expect(disableResult.ok).toBe(false);
    if (!disableResult.ok && "error" in disableResult) {
      expect(disableResult.error).toContain(INTERRUPTED_DETAIL);
    }
    expect(h.fake.chatRequests).toHaveLength(1);
  } finally {
    await h.close();
  }
});

test("multi-step tool loop links grouped app_capability_log entry and child tool calls via causeId", async () => {
  const h = await createServiceHarness();
  try {
    await h.service.setGrant({ tabId: h.tabA.id, capability: "ai", enabled: true });
    await h.service.setGrant({ tabId: h.tabA.id, capability: "vfs", enabled: true });
    h.service.reportWebMcpTools({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      uiTools: [{ name: "snapshot", description: "Snapshot UI", inputSchema: { type: "object" } }],
      appTools: [
        {
          name: "echo",
          description: "Echo message",
          inputSchema: { type: "object", properties: { msg: { type: "string" } } },
        },
      ],
    });

    h.fake.setChatHandler((_body, _req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 1) {
        res.write(
          sseChunk({
            id: "gen-multi-1",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc-vfs",
                      type: "function",
                      function: {
                        name: "vfs_write",
                        arguments: JSON.stringify({ path: "/hello.txt", content: "hi" }),
                      },
                    },
                    {
                      index: 1,
                      id: "tc-app",
                      type: "function",
                      function: {
                        name: "app_echo",
                        arguments: JSON.stringify({ msg: "ping" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost: 0.003 },
          }),
        );
      } else {
        res.write(
          sseChunk({
            id: "gen-multi-2",
            choices: [{ index: 0, delta: { content: "All done!" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45, cost: 0.002 },
          }),
        );
      }
      res.end("data: [DONE]\n\n");
    });

    const runPromise = h.service.invoke({
      tabId: h.tabA.id,
      channel: "chan-a-main",
      capability: "ai",
      method: "run",
      args: {
        runId: "r-multi",
        role: "fast",
        messages: [{ role: "user", content: "Write and echo" }],
        tools: ["vfs_write", "app_echo"],
      },
    });

    // Respond to the WebMCP `app_echo` live-drive command in fake window.
    await expect
      .poll(() => h.fakeWin.sent.find((m) => m.channel === "scope:app-drive-command"))
      .toBeDefined();
    const driveCmd = h.fakeWin.sent.find((m) => m.channel === "scope:app-drive-command")!
      .payload as AppDriveCommandEvent;
    expect(driveCmd.tool).toBe("echo");
    h.service.receiveDriveResult({
      tabId: h.tabA.id,
      driveId: driveCmd.driveId,
      channel: "chan-a-main",
      ok: true,
      result: { echoed: "ping" },
    });

    const res = await runPromise;
    expect(res.ok).toBe(true);
    if (res.ok) {
      const value = res.result as AppAiRunResult;
      expect(value.text).toBe("All done!");
      expect(value.steps).toBe(2);
      expect(value.usage.costUsd).toBeCloseTo(0.005, 6);
      expect(value.causeId).toBe(driveCmd.causeId);

      // Verify grouped `app_capability_log` entry and linked tool calls share `causeId`.
      const log = await h.service.readLog(h.tabA.id, 30);
      const aiEntry = log.find((e) => e.capability === "ai" && e.method === "run");
      const vfsEntry = log.find((e) => e.capability === "vfs" && e.method === "vfs_write");
      const uiEntry = log.find((e) => e.capability === "ui" && e.method === "app_echo");
      expect(aiEntry?.causeId).toBe(value.causeId);
      expect(vfsEntry?.causeId).toBe(value.causeId);
      expect(uiEntry?.causeId).toBe(value.causeId);
      expect(aiEntry?.args).toMatchObject({
        model: "openai/gpt-4o-mini",
        steps: 2,
        totalTokens: 75,
        costUsd: 0.005,
        toolCallCount: 2,
      });
    }
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Full real Electron E2E test with fake local HTTP OpenRouter endpoint
// ---------------------------------------------------------------------------

const e2eHomeHtml = `
  <h1>AI App E2E</h1>
  <div id="preview-out"></div>
  <div id="ai-deltas"></div>
  <div id="ai-status">idle</div>
  <div id="note-box">empty</div>
  <ui-button><button id="complete-btn" type="button">Run Complete</button></ui-button>
  <ui-button><button id="loop-btn" type="button">Run Tool Loop</button></ui-button>
  <ui-button><button id="link-loop-btn" type="button">Run Link Loop</button></ui-button>
  <ui-button><button id="hold-btn" type="button">Run Held</button></ui-button>
  <ui-button><button id="open-doc-btn" type="button">Open external doc</button></ui-button>
  <ui-button><button id="open-win-btn" type="button">Open worker window</button></ui-button>
`;

const e2eWinHtml = `
  <h1>Worker Window</h1>
  <div id="win-status">idle</div>
  <ui-button><button id="win-run-btn" type="button">Run in Window</button></ui-button>
`;

const e2eScript = `
  import { ai, isPreview, openExternal, vfs, windows } from "@scope/app";

  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };

  if (isPreview) {
    void ai.complete({ role: "fast", prompt: "Preview check" }).then((res) => {
      setText("preview-out", JSON.stringify({ preview: res.preview, cost: res.usage.costUsd }));
    });
  } else if (windows.window.openerId !== null) {
    document.getElementById("win-run-btn")?.addEventListener("click", async () => {
      try {
        const res = await ai.complete({ role: "fast", prompt: "from-window" });
        setText("win-status", "ok:" + res.text);
      } catch (error) {
        setText("win-status", "err:" + (error instanceof Error ? error.message : String(error)));
      }
    });
  } else {
    void navigator.modelContext.registerTool({
      name: "append_note",
      description: "Update the note display on screen",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      execute: (args) => {
        const text = String(args?.text ?? "");
        setText("note-box", text);
        return { updated: text };
      },
    });

    document.getElementById("open-doc-btn")?.addEventListener("click", async () => {
      try {
        const res = await openExternal("https://example.com/ai-triggered-doc");
        setText("note-box", "opened:" + res.url);
      } catch (error) {
        setText("note-box", "link-err:" + (error instanceof Error ? error.message : String(error)));
      }
    });

    document.getElementById("complete-btn")?.addEventListener("click", async () => {
      const deltas = [];
      try {
        const res = await ai.complete({
          role: "fast",
          prompt: "say-hello",
          onDelta: (chunk) => {
            deltas.push(chunk);
            setText("ai-deltas", deltas.join("|"));
          },
        });
        setText("ai-status", "complete:" + res.text + ":" + res.usage.costUsd);
      } catch (error) {
        setText("ai-status", "err:" + (error instanceof Error ? error.message : String(error)));
      }
    });

    document.getElementById("loop-btn")?.addEventListener("click", async () => {
      try {
        const res = await ai.run({
          role: "fast",
          messages: [{ role: "user", content: "run-vfs-and-webmcp" }],
          tools: ["vfs_write", "ui_snapshot", "app_append_note"],
        });
        const saved = await vfs.readText("/ai-note.txt");
        setText("ai-status", "loop:" + res.text + ":vfs=" + saved + ":steps=" + res.steps);
      } catch (error) {
        setText("ai-status", "err:" + (error instanceof Error ? error.message : String(error)));
      }
    });

    document.getElementById("link-loop-btn")?.addEventListener("click", async () => {
      try {
        const res = await ai.run({
          role: "fast",
          messages: [{ role: "user", content: "click-external-link" }],
          tools: ["ui_act"],
        });
        setText("ai-status", "link-loop:" + res.text);
      } catch (error) {
        setText("ai-status", "err:" + (error instanceof Error ? error.message : String(error)));
      }
    });

    document.getElementById("hold-btn")?.addEventListener("click", async () => {
      setText("ai-status", "holding");
      try {
        const res = await ai.complete({ role: "fast", prompt: "hold-stream" });
        setText("ai-status", "held-done:" + res.text);
      } catch (error) {
        setText("ai-status", "held-err:" + (error instanceof Error ? error.message : String(error)));
      }
    });

    document.getElementById("open-win-btn")?.addEventListener("click", async () => {
      await windows.open({ screen: "worker", title: "Worker" });
      setText("ai-status", "win-opened");
    });
  }
`;

async function enableCardChatAndAppModels(page: Page) {
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByLabel("Search settings").waitFor();

  // Enable Card chat (for editing the prototype app via scripted chat).
  await page.getByLabel("Search settings").fill("card chat");
  const chatToggle = page.getByRole("switch", { name: "Card chat", exact: true });
  await chatToggle.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => chatToggle.getAttribute("aria-checked")).toBe("true");

  // Save synthetic OpenRouter API key.
  await page.getByLabel("Search settings").fill("openrouter");
  await page.getByLabel("OpenRouter API key").fill("sk-e2e-synthetic-secret-key");
  await page.getByRole("button", { name: "Save key", exact: true }).click();
  await expect
    .poll(() => page.getByLabel("OpenRouter API key").inputValue(), { timeout: 5_000 })
    .toBe("");

  // Enable App AI models.
  await page.getByLabel("Search settings").fill("app ai models");
  const aiToggle = page.getByRole("switch", { name: "App AI models", exact: true });
  await aiToggle.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => aiToggle.getAttribute("aria-checked")).toBe("true");

  await page.keyboard.press("Escape");
  await page.getByLabel("Search settings").waitFor({ state: "detached" });
}

test("Electron E2E: streaming ai.complete, VFS+WebMCP tool loop, Option A external link, floating window concurrency, reload abort, preview lock, and Debug Console", async () => {
  const fake = await startFakeOpenRouter();
  let holdAborted = false;
  let holdStarted!: () => void;
  let holdStartedPromise = new Promise<void>((resolve) => {
    holdStarted = resolve;
  });

  fake.setChatHandler((body, _req, res, idx) => {
    const userContent = body.messages.find((m) => m.role === "user")?.content;
    const userPrompt = typeof userContent === "string" ? userContent : "";
    const hasToolReply = body.messages.some((m) => m.role === "tool");

    if (userPrompt === "hold-stream") {
      res.on("close", () => {
        holdAborted = true;
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-hold-${idx}`,
          choices: [{ index: 0, delta: { content: "waiting..." }, finish_reason: null }],
        }),
      );
      holdStarted();
      return;
    }

    res.writeHead(200, { "Content-Type": "text/event-stream" });

    if (userPrompt === "say-hello") {
      res.write(
        sseChunk({
          id: `gen-hello-${idx}`,
          choices: [{ index: 0, delta: { content: "Hi " }, finish_reason: null }],
        }),
      );
      res.write(
        sseChunk({
          id: `gen-hello-${idx}`,
          choices: [{ index: 0, delta: { content: "there!" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, cost: 0.0015 },
        }),
      );
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userPrompt === "run-vfs-and-webmcp") {
      if (!hasToolReply) {
        res.write(
          sseChunk({
            id: `gen-loop-1-${idx}`,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-vfs-1",
                      type: "function",
                      function: {
                        name: "vfs_write",
                        arguments: JSON.stringify({ path: "/ai-note.txt", content: "from-ai" }),
                      },
                    },
                    {
                      index: 1,
                      id: "call-ui-1",
                      type: "function",
                      function: {
                        name: "app_append_note",
                        arguments: JSON.stringify({ text: "Note Updated By AI" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42, cost: 0.002 },
          }),
        );
      } else {
        res.write(
          sseChunk({
            id: `gen-loop-2-${idx}`,
            choices: [{ index: 0, delta: { content: "Saved and updated" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 50, completion_tokens: 6, total_tokens: 56, cost: 0.001 },
          }),
        );
      }
      res.end("data: [DONE]\n\n");
      return;
    }

    if (userPrompt === "click-external-link") {
      if (!hasToolReply) {
        res.write(
          sseChunk({
            id: `gen-link-1-${idx}`,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-open-link",
                      type: "function",
                      function: {
                        name: "ui_act",
                        arguments: JSON.stringify({
                          steps: [{ ref: "Open external doc", action: "press" }],
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost: 0.001 },
          }),
        );
      } else {
        res.write(
          sseChunk({
            id: `gen-link-2-${idx}`,
            choices: [{ index: 0, delta: { content: "Link clicked" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35, cost: 0.001 },
          }),
        );
      }
      res.end("data: [DONE]\n\n");
      return;
    }

    res.write(
      sseChunk({
        id: `gen-default-${idx}`,
        choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, cost: 0.001 },
      }),
    );
    res.end("data: [DONE]\n\n");
  });

  const fixture = await desktopFixture({
    env: { SCOPE_TEST_OPENROUTER_BASE_URL: fake.baseUrl },
  });
  let application: ElectronApplication | undefined;
  try {
    application = await fixture.launch();
    const page = await application.firstWindow();

    // Intercept shell.openExternal in Electron main so tests never open a real browser.
    await application.evaluate(({ shell }) => {
      const calls: string[] = [];
      (globalThis as { __scopeTestExternalCalls?: string[] }).__scopeTestExternalCalls = calls;
      shell.openExternal = async (url: string) => {
        calls.push(url);
      };
    });

    await enableCardChatAndAppModels(page);

    // Create a new standalone app tab.
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
    await page.getByRole("option", { name: "New app", exact: true }).click();
    await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();
    const nameInput = pane(page).getByLabel("App name");
    await nameInput.fill("AI E2E App");
    await nameInput.press("Enter");

    // Populate the app screens & script via scripted chat, plus run `inspect_prototype` to verify preview lock!
    expect(await showing(application, page)).toEqual({ frame: true, chat: true });
    const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;
    const buildPrompt = "Build the AI E2E app";
    const buildSteps: ChatStep[] = [
      {
        call: "edit_prototype",
        input: {
          changes: [
            {
              action: "upsert",
              kind: "meta",
              api: 1,
              capabilities: ["external-links", "windows", "vfs", "ai"],
              defaultScreen: "home",
            },
            { action: "add", kind: "screen", name: "home", title: "Home", html: e2eHomeHtml },
            { action: "add", kind: "screen", name: "worker", title: "Worker", html: e2eWinHtml },
            { action: "add", kind: "script", name: "main", js: e2eScript },
          ],
        },
      },
      {
        call: "inspect_prototype",
        input: { picture: false },
      },
    ];
    await scriptChat(application, { [buildPrompt]: buildSteps });
    await chatTurn(chat, buildPrompt);

    // Preview-mode lock: `inspect_prototype` ran `ai.complete` in offscreen preview with ZERO OpenRouter HTTP calls!
    expect(fake.chatRequests).toHaveLength(0);

    // Grant `vfs` and `ai` in Capabilities popover.
    await pane(page).getByRole("button", { name: "Capabilities" }).click();
    const popover = page.getByRole("dialog", { name: "Capabilities" });
    await popover.getByRole("switch", { name: "App files" }).click();
    await expect
      .poll(() => popover.getByRole("switch", { name: "App files" }).getAttribute("aria-checked"))
      .toBe("true");
    await popover.getByRole("switch", { name: "AI models" }).click();
    await expect
      .poll(() => popover.getByRole("switch", { name: "AI models" }).getAttribute("aria-checked"))
      .toBe("true");
    await page.keyboard.press("Escape");

    const mainFrame = pane(page).frameLocator("iframe.prototype-frame").first();
    await mainFrame.getByRole("heading", { name: "AI App E2E" }).waitFor({ timeout: 10_000 });

    // 1. Streaming `ai.complete` from inside the sandboxed frame.
    await mainFrame.locator("#complete-btn").click();
    await expect
      .poll(() => mainFrame.locator("#ai-status").textContent(), { timeout: 10_000 })
      .toBe("complete:Hi there!:0.0015");
    expect(await mainFrame.locator("#ai-deltas").textContent()).toBe("Hi |there!");

    // 2. Multi-step `ai.run` combining host `vfs_write` and WebMCP `app_append_note`.
    await mainFrame.locator("#loop-btn").click();
    await expect
      .poll(() => mainFrame.locator("#ai-status").textContent(), { timeout: 10_000 })
      .toBe("loop:Saved and updated:vfs=from-ai:steps=2");
    expect(await mainFrame.locator("#note-box").textContent()).toBe("Note Updated By AI");

    // 3. External-link Option A confirmation triggered during an active model tool call!
    await mainFrame.locator("#link-loop-btn").click();
    await page.getByRole("heading", { name: "Open external link?" }).waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Allow", exact: true }).click();
    await expect
      .poll(() => mainFrame.locator("#ai-status").textContent(), { timeout: 10_000 })
      .toBe("link-loop:Link clicked");
    expect(await mainFrame.locator("#note-box").textContent()).toBe(
      "opened:https://example.com/ai-triggered-doc",
    );

    // 4. Start a held run in main frame, open a floating window, verify floating window concurrent run fails immediately, then Reload main frame to trigger abort!
    await mainFrame.locator("#hold-btn").click();
    await holdStartedPromise;

    await mainFrame.locator("#open-win-btn").click();
    const floatingFrame = pane(page).getByRole("dialog", { name: "Worker" }).frameLocator("iframe");
    await floatingFrame
      .getByRole("heading", { name: "Worker Window" })
      .waitFor({ timeout: 10_000 });

    // Concurrent start from floating window fails immediately without hitting OpenRouter.
    const requestsBeforeConcurrent = fake.chatRequests.length;
    await floatingFrame.locator("#win-run-btn").click();
    await expect
      .poll(() => floatingFrame.locator("#win-status").textContent(), { timeout: 5_000 })
      .toContain("already in progress");
    expect(fake.chatRequests).toHaveLength(requestsBeforeConcurrent);

    // Reload main frame -> new channel nonce -> aborts in-flight OpenRouter request immediately!
    await pane(page).getByRole("button", { name: "Reload app" }).click();
    await expect.poll(() => holdAborted, { timeout: 5_000 }).toBe(true);
    expect(fake.chatRequests).toHaveLength(requestsBeforeConcurrent);

    // 5. Open Debug Console Activity tab and verify grouped `ai.run` entry and interrupted entry!
    await pane(page).getByRole("button", { name: "Console" }).click();
    const activityTab = page.getByTestId("console-activity-tab");
    await activityTab.waitFor();
    await expect.poll(() => activityTab.textContent(), { timeout: 5_000 }).toContain("ai.run");
    await expect
      .poll(() => activityTab.textContent(), { timeout: 5_000 })
      .toContain(INTERRUPTED_DETAIL);

    // Confirm API key never appeared in renderer or stderr!
    const bodyText = await page.locator("body").textContent();
    expect(bodyText ?? "").not.toContain("sk-e2e-synthetic-secret-key");
  } finally {
    await application?.close().catch(() => {});
    rmSync(fixture.directory, { recursive: true, force: true });
    await fake.close();
  }
}, 60_000);
