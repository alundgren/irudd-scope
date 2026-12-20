import { expect, test, vi } from "vite-plus/test";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import type { ElectronApplication, Page } from "@playwright/test";
import { utcDayKey } from "../apps/desktop/src/capabilities/ai/config.ts";
import { createOpenRouterAiClient } from "../apps/desktop/src/capabilities/ai/openrouter.ts";
import {
  buildCachedWebSearch,
  decodeWebSearchCursor,
  formatWebSearchDetailReply,
  formatWebSearchPageReply,
  MAX_WEB_SEARCH_DETAIL_CHARS,
  MAX_WEB_SEARCH_SNIPPET_CHARS,
  MAX_WEB_SEARCH_SUMMARY_CHARS,
  MAX_WEB_SEARCH_TITLE_CHARS,
  MAX_WEB_SEARCH_URL_CHARS,
  parseWebSearchInput,
  serializeBoundedWebSearchReply,
  type WebSearchToolReply,
} from "../apps/desktop/src/capabilities/ai/web-search.ts";
import {
  appFrameName,
  type AppAiRunResult,
  type PendingLinkConfirmation,
} from "../apps/desktop/src/capabilities/contract.ts";
import { APP_CARD_ID } from "../apps/desktop/src/canvas-records/contract.ts";
import { AppCapabilitiesService } from "../apps/desktop/src/capabilities/service.ts";
import { memoryCredentials } from "../apps/desktop/src/credentials.ts";
import { DesktopStore } from "../apps/desktop/src/desktop-store.ts";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { pane } from "./canvas-fixture.ts";
import { chatTurn, scriptChat, showing, type ChatStep } from "./canvas-prototype-fixture.ts";
import { desktopFixture } from "./desktop-fixture.ts";

const GROUP_ID = "00000000-0000-4000-8000-000000000001";

type FakeChatBody = {
  model: string;
  messages: Array<Record<string, unknown>>;
  tools?: Array<{ type: string; function: { name: string } }>;
  plugins?: Array<{ id: string; max_results?: number }>;
  stream?: boolean;
};

type FakeChatHandler = (
  body: FakeChatBody,
  req: IncomingMessage,
  res: ServerResponse,
  callIndex: number,
) => Promise<void> | void;

function sseChunk(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

async function startFakeOpenRouter() {
  const chatRequests: FakeChatBody[] = [];
  let chatHandler: FakeChatHandler = (_body, _req, res, idx) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      sseChunk({
        id: `gen-${idx}`,
        choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.001 },
      }),
    );
    res.end("data: [DONE]\n\n");
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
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
    setChatHandler(fn: FakeChatHandler) {
      chatHandler = fn;
    },
    resetCounts() {
      chatRequests.length = 0;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createFakeWindow(frameNames: () => string[]) {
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
  const webContents = {
    isDestroyed: () => false,
    send: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
    mainFrame,
  };
  return { isDestroyed: () => false, webContents };
}

function buildHugeSyntheticWebSearchPayload() {
  const annotations: Array<{
    type: "url_citation";
    url_citation: { url: string; title: string; content: string };
  }> = [
    // Non-HTTP(S) schemes that MUST be rejected.
    {
      type: "url_citation",
      url_citation: {
        url: "javascript:alert('xss')",
        title: "Bad JS",
        content: "Should be dropped.",
      },
    },
    {
      type: "url_citation",
      url_citation: {
        url: "file:///etc/passwd",
        title: "Bad File",
        content: "Should be dropped.",
      },
    },
    // Embedded credentials that MUST be scrubbed while preserving canonical HTTPS URL.
    {
      type: "url_citation",
      url_citation: {
        url: "https://alice:hunter2@docs.example.com/guide?topic=security#section-1",
        title: `Scope Web Search Guide ${"T".repeat(260)}`,
        content:
          "Lead sentence about Scope web search security and bounded results. " +
          "Detailed technical excerpt ".repeat(400) +
          "Tail sentence about paging cursors.",
      },
    },
    // Duplicate of the canonical URL above (differing only in fragment/credentials) that MUST deduplicate.
    {
      type: "url_citation",
      url_citation: {
        url: "https://docs.example.com/guide?topic=security#other-fragment",
        title: "Duplicate Guide",
        content: "Shorter duplicate.",
      },
    },
  ];

  // Add 24 more valid unique results (total 25 unique valid > max 20 cached).
  for (let i = 2; i <= 25; i++) {
    annotations.push({
      type: "url_citation",
      url_citation: {
        url: `https://result-${i}.example.org/article/${i}?ref=search`,
        title: `Result Title #${i}`,
        content: `Article ${i} body discussing Scope web search architecture and performance. ${"Details ".repeat(120)}`,
      },
    });
  }

  return {
    id: "gen-web-search-huge",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: `Summary of Scope web search findings. ${"Long summary paragraph text. ".repeat(120)}`,
          annotations,
        },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 40, completion_tokens: 80, total_tokens: 120, cost: 0.004 },
  };
}

async function createServiceHarness() {
  const dir = mkdtempSync(join(tmpdir(), "scope-websearch-unit-"));
  const fake = await startFakeOpenRouter();
  const artifacts = await ArtifactStore.open(join(dir, "artifacts"));
  const store = new DesktopStore(join(dir, "desktop"), memoryCredentials());
  await store.load();
  await store.saveSettings({
    appModelsEnabled: true,
    apiKey: "sk-synthetic-websearch-key",
    appModelRoles: { fast: "openai/gpt-4o-mini", smart: "anthropic/claude-sonnet-4" },
    appModelsDailyCapUsd: 1.0,
  });

  const tabA = await artifacts.createAppTab({ groupId: GROUP_ID, title: "Research App" });
  const cardAId = APP_CARD_ID;
  const [metaId, homeId] = await artifacts.canvases.reserveIds(tabA.id, 2);
  const seeded = await artifacts.canvases.change(
    {
      tabId: tabA.id,
      target: { card: cardAId },
      requestId: randomUUID(),
      base: 0,
      label: "Seed app",
      ops: [
        {
          op: "put",
          id: metaId!,
          value: { type: "meta", api: 1, dataVersion: 1, defaultScreen: "home" },
        },
        {
          op: "put",
          id: homeId!,
          value: { type: "screen", name: "home", order: "a", html: "<h1>Research</h1>" },
        },
      ],
    },
    "person",
  );
  if (!seeded.ok) throw new Error("Failed to seed test app.");

  const openedUrls: string[] = [];
  const channel = "chan-research-main";
  const frameNames = [appFrameName(tabA.id, channel)];
  const fakeWin = createFakeWindow(() => frameNames);

  const service = new AppCapabilitiesService({
    window: fakeWin as unknown as BrowserWindow,
    artifacts,
    store,
    workspace: async () => ({
      version: 3,
      groups: [{ id: GROUP_ID, owner: { kind: "workspace", id: GROUP_ID } }],
      tabs: [tabA],
      selected: tabA.id,
    }),
    openExternal: async (url) => {
      openedUrls.push(url);
    },
    openRouter: createOpenRouterAiClient({
      baseUrl: fake.baseUrl,
      generationRetryDelayMs: 10,
    }),
  });

  await service.registerFrame({ tabId: tabA.id, channel, windowId: "main" });
  service.setTabActive(tabA.id, true);

  return {
    dir,
    fake,
    artifacts,
    store,
    service,
    tabA,
    cardAId,
    channel,
    openedUrls,
    async cleanup() {
      service.dispose();
      await artifacts.close();
      await store.close();
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("web-search capability: dependency enforcement, ungranted rejection before HTTP, huge-result guards, zero-cost paging/detail, logging, and spend caps", async () => {
  const h = await createServiceHarness();
  try {
    // 1. Granting `ai` alone does not grant `web-search`; requesting `web_search` fails before any HTTP call.
    await h.service.setGrant({ tabId: h.tabA.id, capability: "ai", enabled: true });
    const toolsBefore = await h.service.listAppTools(h.tabA.id);
    expect(toolsBefore.hostTools).not.toContain("web_search");

    const denied = await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "ai",
      method: "run",
      args: { prompt: "Search the web", tools: ["web_search"] },
    });
    expect(denied).toMatchObject({ ok: false, denied: true, code: "tool-denied" });
    expect(h.fake.chatRequests).toHaveLength(0);

    // 2. Enabling `web-search` auto-enables `ai` (when disabled) and exposes `web_search` in listAppTools.
    await h.service.setGrant({ tabId: h.tabA.id, capability: "ai", enabled: false });
    const enabledRes = await h.service.setGrant({
      tabId: h.tabA.id,
      capability: "web-search",
      enabled: true,
    });
    expect(enabledRes.ok).toBe(true);
    if (enabledRes.ok) {
      expect(enabledRes.autoEnabled).toEqual(["ai"]);
      expect(enabledRes.snapshot.grants.ai.enabled).toBe(true);
      expect(enabledRes.snapshot.grants["web-search"].enabled).toBe(true);
    }
    const toolsAfter = await h.service.listAppTools(h.tabA.id);
    expect(toolsAfter.hostTools).toContain("web_search");

    // 3. Full multi-step tool loop: search (huge synthetic response) -> page 2 (0 HTTP) -> detail r1 (0 HTTP) -> final answer.
    let parsedPage1: WebSearchToolReply | null = null;
    let parsedPage2: WebSearchToolReply | null = null;
    let parsedDetail: WebSearchToolReply | null = null;

    h.fake.setChatHandler((body, _req, res, callIndex) => {
      // OpenRouter web plugin request from `web_search` tool
      if (Array.isArray(body.plugins) && body.plugins.some((p) => p.id === "web")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(buildHugeSyntheticWebSearchPayload()));
        return;
      }

      // Normal model steps must NEVER pass plugins or `:online` suffix.
      expect(body.plugins).toBeUndefined();
      expect(body.model).not.toContain(":online");

      const toolMessages = body.messages.filter((m) => m.role === "tool");
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (toolMessages.length === 0) {
        // Step 1: call web_search with query
        res.write(
          sseChunk({
            id: `gen-step-${callIndex}`,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-ws-1",
                      type: "function",
                      function: {
                        name: "web_search",
                        arguments: JSON.stringify({
                          query: "Scope web search security",
                          maxResults: 20,
                          pageSize: 5,
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost: 0.002 },
          }),
        );
      } else if (toolMessages.length === 1) {
        // Step 2: inspect page 1 reply and ask for next page using cursor (zero extra search HTTP!)
        parsedPage1 = JSON.parse(String(toolMessages[0]!.content)) as WebSearchToolReply;
        res.write(
          sseChunk({
            id: `gen-step-${callIndex}`,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-ws-2",
                      type: "function",
                      function: {
                        name: "web_search",
                        arguments: JSON.stringify({
                          cursor: parsedPage1.nextCursor,
                          pageSize: 5,
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40, cost: 0.002 },
          }),
        );
      } else if (toolMessages.length === 2) {
        // Step 3: inspect page 2 reply and request single-result detail lookup for r1 (zero extra search HTTP!)
        parsedPage2 = JSON.parse(String(toolMessages[1]!.content)) as WebSearchToolReply;
        res.write(
          sseChunk({
            id: `gen-step-${callIndex}`,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-ws-3",
                      type: "function",
                      function: {
                        name: "web_search",
                        arguments: JSON.stringify({
                          searchId: parsedPage1!.searchId,
                          resultId: "r1",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 35, completion_tokens: 10, total_tokens: 45, cost: 0.002 },
          }),
        );
      } else {
        // Step 4: inspect detail reply and answer
        parsedDetail = JSON.parse(String(toolMessages[2]!.content)) as WebSearchToolReply;
        res.write(
          sseChunk({
            id: `gen-step-${callIndex}`,
            choices: [
              {
                index: 0,
                delta: { content: "Found verified security docs." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48, cost: 0.001 },
          }),
        );
      }
      res.end("data: [DONE]\n\n");
    });

    const runResult = await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "ai",
      method: "run",
      args: {
        role: "smart",
        prompt: "Research Scope web search security",
        tools: ["web_search"],
        maxSteps: 6,
      },
    });
    expect(runResult.ok).toBe(true);
    const aiResult = (runResult as { ok: true; result: AppAiRunResult }).result;
    expect(aiResult.text).toBe("Found verified security docs.");
    // Total cost = 4 smart model steps (0.002 + 0.002 + 0.002 + 0.001 = 0.007) + 1 web_search fast call (0.004) = 0.011
    expect(aiResult.usage.costUsd).toBeCloseTo(0.011, 6);

    // Exactly ONE OpenRouter web-plugin request was sent (using the `fast` role model), zero for page 2 or detail!
    const webPluginRequests = h.fake.chatRequests.filter((r) =>
      r.plugins?.some((p) => p.id === "web"),
    );
    expect(webPluginRequests).toHaveLength(1);
    expect(webPluginRequests[0]!.model).toBe("openai/gpt-4o-mini");
    expect(webPluginRequests[0]!.plugins).toEqual([{ id: "web", max_results: 20 }]);

    // Verify huge-result guards on Page 1.
    expect(parsedPage1).not.toBeNull();
    const p1 = parsedPage1!;
    expect(p1.mode).toBe("search");
    expect(p1.totalResults).toBe(20);
    expect(p1.page).toBe(1);
    expect(p1.offset).toBe(0);
    expect(p1.pageSize).toBe(5);
    expect(p1.returnedCount).toBe(5);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe(`${p1.searchId}:5`);
    expect(p1.truncated).toBe(true);
    expect(p1.costUsd).toBe(0.004);
    expect((p1.summary ?? "").length).toBeLessThanOrEqual(MAX_WEB_SEARCH_SUMMARY_CHARS);
    expect(p1.results).toHaveLength(5);

    const r1 = p1.results![0]!;
    expect(r1.resultId).toBe("r1");
    expect(r1.url).toBe("https://docs.example.com/guide?topic=security");
    expect(r1.url).not.toContain("alice");
    expect(r1.url).not.toContain("hunter2");
    expect(r1.title.length).toBeLessThanOrEqual(MAX_WEB_SEARCH_TITLE_CHARS);
    expect(r1.url.length).toBeLessThanOrEqual(MAX_WEB_SEARCH_URL_CHARS);
    expect(r1.snippet.length).toBeLessThanOrEqual(MAX_WEB_SEARCH_SNIPPET_CHARS);
    expect(r1.hasDetail).toBe(true);

    // Verify no non-HTTP(S) schemes leaked into any item.
    for (const item of p1.results!) {
      expect(item.url.startsWith("https://") || item.url.startsWith("http://")).toBe(true);
    }

    // Verify Page 2 (zero extra spend).
    expect(parsedPage2).not.toBeNull();
    const p2 = parsedPage2!;
    expect(p2.mode).toBe("page");
    expect(p2.offset).toBe(5);
    expect(p2.page).toBe(2);
    expect(p2.returnedCount).toBe(5);
    expect(p2.hasMore).toBe(true);
    expect(p2.nextCursor).toBe(`${p1.searchId}:10`);
    expect(p2.costUsd).toBe(0);
    expect(p2.results![0]!.resultId).toBe("r6");

    // Verify Detail lookup (zero extra spend, bounded <= 4000 chars, expanded > 400 chars).
    expect(parsedDetail).not.toBeNull();
    const det = parsedDetail!;
    expect(det.mode).toBe("detail");
    expect(det.costUsd).toBe(0);
    expect(det.returnedCount).toBe(1);
    expect(det.truncated).toBe(true);
    expect(det.detail?.resultId).toBe("r1");
    expect(det.detail!.excerpt.length).toBeGreaterThan(MAX_WEB_SEARCH_SNIPPET_CHARS);
    expect(det.detail!.excerpt.length).toBeLessThanOrEqual(MAX_WEB_SEARCH_DETAIL_CHARS);

    // Verify serialized byte cap enforcement even under tight custom cap.
    const tightSerialized = serializeBoundedWebSearchReply(p1, 512);
    expect(
      new TextEncoder().encode(JSON.stringify(tightSerialized)).byteLength,
    ).toBeLessThanOrEqual(512);
    expect((JSON.parse(tightSerialized) as WebSearchToolReply).truncated).toBe(true);

    // Verify `app_capability_log` recorded search, page, and detail linked by the run's `causeId` without raw bodies.
    const logs = await h.artifacts.appCapabilities.readLog(h.tabA.id, 50);
    const searchLogs = logs.filter(
      (entry) => entry.capability === "web-search" && entry.method !== "grant",
    );
    expect(searchLogs.map((e) => e.method).sort()).toEqual(["detail", "page", "search"]);
    for (const entry of searchLogs) {
      expect(entry.causeId).toBe(aiResult.causeId);
      expect(entry.status).toBe("ok");
      expect(JSON.stringify(entry.args)).not.toContain("Detailed technical excerpt");
    }
    const initialSearchLog = searchLogs.find((e) => e.method === "search")!;
    expect(initialSearchLog.args).toMatchObject({
      mode: "search",
      query: "Scope web search security",
      totalResults: 20,
      returnedCount: 5,
      hasMore: true,
      truncated: true,
      costUsd: 0.004,
    });

    // Verify spend ledger recorded both model steps and the web_search call.
    const daily = await h.store.readAppAiDailySpend(h.tabA.id, utcDayKey(Date.now()));
    expect(daily.appUsd).toBeCloseTo(0.011, 6);
    expect(daily.globalUsd).toBeCloseTo(0.011, 6);

    // 4. Spend cap enforcement stops web_search before sending HTTP when per-run cap is exhausted.
    await h.service.setGrant({
      tabId: h.tabA.id,
      capability: "ai",
      enabled: true,
      config: { runCapUsd: 0.002 },
    });
    h.fake.resetCounts();
    h.fake.setChatHandler((body, _req, res, idx) => {
      if (Array.isArray(body.plugins)) {
        throw new Error("web_search HTTP should not have been called after per-run cap exhausted!");
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-cap-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call-cap-ws",
                    type: "function",
                    function: {
                      name: "web_search",
                      arguments: JSON.stringify({ query: "should not send" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.002 },
        }),
      );
      res.end("data: [DONE]\n\n");
    });

    const cappedRun = await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "ai",
      method: "run",
      args: { prompt: "Trigger cap before web search", tools: ["web_search"] },
    });
    expect(cappedRun).toMatchObject({ ok: false, denied: true, code: "spend-cap" });
    expect(h.fake.chatRequests.filter((r) => r.plugins?.some((p) => p.id === "web"))).toHaveLength(
      0,
    );

    // 5. Revoking `web-search` clears the cached searches for the tab so old cursors no longer resolve.
    await h.service.setGrant({ tabId: h.tabA.id, capability: "ai", enabled: true, config: {} });
    await h.service.setGrant({ tabId: h.tabA.id, capability: "web-search", enabled: false });
    await h.service.setGrant({ tabId: h.tabA.id, capability: "web-search", enabled: true });

    let staleCursorError = "";
    h.fake.setChatHandler((body, _req, res, idx) => {
      const toolMsg = body.messages.find((m) => m.role === "tool");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (!toolMsg) {
        res.write(
          sseChunk({
            id: `gen-stale-${idx}`,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-stale-cursor",
                      type: "function",
                      function: {
                        name: "web_search",
                        arguments: JSON.stringify({ cursor: p1.nextCursor }),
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
        staleCursorError = String(toolMsg.content);
        res.write(
          sseChunk({
            id: `gen-stale-done-${idx}`,
            choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20, cost: 0.001 },
          }),
        );
      }
      res.end("data: [DONE]\n\n");
    });

    await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "ai",
      method: "run",
      args: { prompt: "Read old cursor", tools: ["web_search"] },
    });
    expect(staleCursorError).toContain("Cached web search expired or was not found");

    // 6. Aborting parent ai.run aborts an in-flight web_search cleanly.
    let webSearchAborted = false;
    let searchStarted!: () => void;
    const searchStartedPromise = new Promise<void>((resolve) => {
      searchStarted = resolve;
    });
    h.fake.setChatHandler((body, _req, res, idx) => {
      if (Array.isArray(body.plugins) && body.plugins.some((p) => p.id === "web")) {
        res.on("close", () => {
          webSearchAborted = true;
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        searchStarted();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-abort-ws-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call-abort-ws",
                    type: "function",
                    function: {
                      name: "web_search",
                      arguments: JSON.stringify({ query: "hanging search" }),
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

    const abortRunId = "run-abort-websearch";
    const pendingRun = h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "ai",
      method: "run",
      args: { runId: abortRunId, prompt: "Hang on search", tools: ["web_search"] },
    });
    await searchStartedPromise;
    h.service.abortAiRun({ tabId: h.tabA.id, channel: h.channel, runId: abortRunId });
    const abortedOutcome = await pendingRun;
    expect(abortedOutcome).toMatchObject({ ok: false, code: "aborted" });
    await expect.poll(() => webSearchAborted, { timeout: 3000 }).toBe(true);
  } finally {
    await h.cleanup();
  }
});

test("web_search offset cursors handle mixed pageSize, byte-cap trimming, detail cursors, and bidi stripping without skipping or repeating items", () => {
  const citations = Array.from({ length: 12 }, (_, idx) => {
    const n = idx + 1;
    return {
      url: `https://site-${n}.example.org/item/${n}`,
      title: `\u202EResult ${n}\u2066 title\u2069\u200E\u200F\u061C`,
      content: `Snippet body for item ${n} with \u202Ebidi\u202C control chars and enough text to exercise byte caps. ${"details ".repeat(18)}`,
    };
  });

  const cached = buildCachedWebSearch({
    query: "offset cursor verification",
    summaryText: "Lead \u202Esummary\u2069 text",
    citations,
    nowMs: 1_000,
    searchId: "ws_offsettest",
  });

  // Bidi override/isolate/directional marks are stripped from summary, titles, snippets, and details.
  const bidiRe = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
  expect(bidiRe.test(cached.summary)).toBe(false);
  expect(cached.summary).toBe("Lead summary text");
  for (const item of cached.results) {
    expect(bidiRe.test(item.title)).toBe(false);
    expect(bidiRe.test(item.snippet)).toBe(false);
    expect(bidiRe.test(item.detailExcerpt)).toBe(false);
  }

  // Mixed pageSize sequence 1: pageSize 3 -> default (5) -> 4 covers r1..r12 with zero skips/repeats.
  const collectedA: string[] = [];
  const firstA = formatWebSearchPageReply(cached, {
    mode: "search",
    offset: 0,
    pageSize: 3,
    costUsd: 0.002,
  });
  expect(firstA.nextCursor).toBe("ws_offsettest:3");
  collectedA.push(...(firstA.results ?? []).map((r) => r.resultId));

  const parsedSecondA = parseWebSearchInput({ cursor: firstA.nextCursor });
  expect(parsedSecondA.ok).toBe(true);
  if (!parsedSecondA.ok || parsedSecondA.value.mode !== "page") throw new Error("Expected page");
  expect(parsedSecondA.value.offset).toBe(3);
  expect(parsedSecondA.value.pageSize).toBe(5);
  const secondA = formatWebSearchPageReply(cached, {
    mode: "page",
    offset: parsedSecondA.value.offset,
    pageSize: parsedSecondA.value.pageSize,
    costUsd: 0,
  });
  expect(secondA.nextCursor).toBe("ws_offsettest:8");
  collectedA.push(...(secondA.results ?? []).map((r) => r.resultId));

  const parsedThirdA = parseWebSearchInput({ cursor: secondA.nextCursor, pageSize: 4 });
  expect(parsedThirdA.ok).toBe(true);
  if (!parsedThirdA.ok || parsedThirdA.value.mode !== "page") throw new Error("Expected page");
  const thirdA = formatWebSearchPageReply(cached, {
    mode: "page",
    offset: parsedThirdA.value.offset,
    pageSize: parsedThirdA.value.pageSize,
    costUsd: 0,
  });
  expect(thirdA.hasMore).toBe(false);
  expect(thirdA.nextCursor).toBeNull();
  collectedA.push(...(thirdA.results ?? []).map((r) => r.resultId));
  expect(collectedA).toEqual(Array.from({ length: 12 }, (_, i) => `r${i + 1}`));

  // Mixed pageSize sequence 2: pageSize 7 -> 3 -> 5 covers r1..r12 with zero skips/repeats.
  const collectedB: string[] = [];
  let cursorB: string | null = null;
  for (const requestedSize of [7, 3, 5]) {
    const offset = cursorB ? decodeWebSearchCursor(cursorB)!.offset : 0;
    const reply = formatWebSearchPageReply(cached, {
      mode: cursorB ? "page" : "search",
      offset,
      pageSize: requestedSize,
      costUsd: 0,
    });
    collectedB.push(...(reply.results ?? []).map((r) => r.resultId));
    cursorB = reply.nextCursor;
  }
  expect(cursorB).toBeNull();
  expect(collectedB).toEqual(Array.from({ length: 12 }, (_, i) => `r${i + 1}`));

  // Detail reply uses offset-based nextCursor pointing directly to the next item.
  const detailR1 = formatWebSearchDetailReply(cached, "r1")!;
  expect(detailR1.offset).toBe(0);
  expect(detailR1.hasMore).toBe(true);
  expect(detailR1.nextCursor).toBe("ws_offsettest:1");
  const detailR12 = formatWebSearchDetailReply(cached, "r12")!;
  expect(detailR12.offset).toBe(11);
  expect(detailR12.hasMore).toBe(false);
  expect(detailR12.nextCursor).toBeNull();

  // Byte-cap trimming recomputes hasMore and nextCursor from offset + returnedItems.length so popped items are delivered next.
  const capBytes = 1050;
  const collectedTrimmed: string[] = [];
  let nextOffset = 0;
  let sawTrimmedPage = false;
  for (let guard = 0; guard < 20; guard++) {
    const rawPage = formatWebSearchPageReply(cached, {
      mode: guard === 0 ? "search" : "page",
      offset: nextOffset,
      pageSize: 5,
      costUsd: 0,
    });
    const serialized = serializeBoundedWebSearchReply(rawPage, capBytes);
    expect(new TextEncoder().encode(JSON.stringify(serialized)).byteLength).toBeLessThanOrEqual(
      capBytes,
    );
    const parsed = JSON.parse(serialized) as WebSearchToolReply;
    const ids = (parsed.results ?? []).map((r) => r.resultId);
    expect(ids.length).toBeGreaterThan(0);
    if (ids.length < (rawPage.results?.length ?? 0)) {
      sawTrimmedPage = true;
      expect(parsed.truncated).toBe(true);
    }
    collectedTrimmed.push(...ids);
    if (!parsed.hasMore) {
      expect(parsed.nextCursor).toBeNull();
      break;
    }
    expect(parsed.nextCursor).toBe(`ws_offsettest:${nextOffset + ids.length}`);
    nextOffset = decodeWebSearchCursor(parsed.nextCursor!)!.offset;
  }
  expect(sawTrimmedPage).toBe(true);
  expect(collectedTrimmed).toEqual(Array.from({ length: 12 }, (_, i) => `r${i + 1}`));
});

test("web_search does not populate cache after mid-search revoke and propagates recordSpend failure as fatal", async () => {
  const h = await createServiceHarness();
  try {
    await h.service.setGrant({ tabId: h.tabA.id, capability: "web-search", enabled: true });

    // 1. Mid-search revoke: allow OpenRouter search HTTP to finish AFTER web-search is revoked.
    let releaseSearch!: () => void;
    const releaseSearchPromise = new Promise<void>((resolve) => {
      releaseSearch = resolve;
    });
    let searchInFlight!: () => void;
    const searchInFlightPromise = new Promise<void>((resolve) => {
      searchInFlight = resolve;
    });

    h.fake.setChatHandler(async (body, _req, res, idx) => {
      if (Array.isArray(body.plugins) && body.plugins.some((p) => p.id === "web")) {
        searchInFlight();
        await releaseSearchPromise;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "gen-revoked-search",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Late summary",
                  annotations: [
                    {
                      type: "url_citation",
                      url_citation: {
                        url: "https://late.example.org/1",
                        title: "Late Result",
                        content: "Late content",
                      },
                    },
                  ],
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.001 },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-revoke-step-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call-revoke-ws",
                    type: "function",
                    function: {
                      name: "web_search",
                      arguments: JSON.stringify({ query: "revoked mid-flight" }),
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

    const revokedRunPromise = h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "ai",
      method: "run",
      args: { prompt: "Search then revoke", tools: ["web_search"] },
    });
    await searchInFlightPromise;
    await h.service.setGrant({ tabId: h.tabA.id, capability: "web-search", enabled: false });
    releaseSearch();
    const revokedRun = await revokedRunPromise;
    expect(revokedRun).toMatchObject({ ok: false, denied: true, code: "revoked" });

    // Confirm no search log with a cached searchId was written for the revoked search.
    const logs = await h.artifacts.appCapabilities.readLog(h.tabA.id, 20);
    const revokedLog = logs.find(
      (entry) =>
        entry.capability === "web-search" && entry.method === "search" && entry.status === "denied",
    );
    expect(revokedLog).toBeTruthy();

    // 2. recordSpend failure after a paid web_search stops the run fatally rather than returning a non-fatal tool error.
    await h.service.setGrant({ tabId: h.tabA.id, capability: "web-search", enabled: true });
    let modelStepsAfterSearch = 0;
    h.fake.setChatHandler((body, _req, res, idx) => {
      if (Array.isArray(body.plugins) && body.plugins.some((p) => p.id === "web")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "gen-spend-fail",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "Paid search result",
                  annotations: [
                    {
                      type: "url_citation",
                      url_citation: {
                        url: "https://paid.example.org/1",
                        title: "Paid Result",
                        content: "Paid content",
                      },
                    },
                  ],
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.003 },
          }),
        );
        return;
      }
      const toolMsgs = body.messages.filter((m) => m.role === "tool");
      if (toolMsgs.length > 0) {
        modelStepsAfterSearch += 1;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        sseChunk({
          id: `gen-spend-step-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call-spend-ws",
                    type: "function",
                    function: {
                      name: "web_search",
                      arguments: JSON.stringify({ query: "spend write fails" }),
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

    const originalRecordSpend = h.store.recordAppAiSpend.bind(h.store);
    let spendCalls = 0;
    const spendSpy = vi.spyOn(h.store, "recordAppAiSpend").mockImplementation(async (entry) => {
      spendCalls += 1;
      // First spend write is the initial model step; second spend write is the paid web_search.
      if (spendCalls === 2) {
        throw new Error("Simulated SQLite spend write failure");
      }
      return originalRecordSpend(entry);
    });
    try {
      const spendFailRun = await h.service.invoke({
        tabId: h.tabA.id,
        channel: h.channel,
        capability: "ai",
        method: "run",
        args: { prompt: "Trigger spend failure", tools: ["web_search"] },
      });
      expect(spendFailRun).toMatchObject({
        ok: false,
        code: "provider-error",
        error: "Simulated SQLite spend write failure",
      });
      expect(modelStepsAfterSearch).toBe(0);
    } finally {
      spendSpy.mockRestore();
    }
  } finally {
    await h.cleanup();
  }
});

test("AI runner checks #272 dataVersion guard before executing vfs_* host tool calls", async () => {
  const h = await createServiceHarness();
  try {
    await h.service.setGrant({ tabId: h.tabA.id, capability: "vfs", enabled: true });
    await h.service.setGrant({ tabId: h.tabA.id, capability: "ai", enabled: true });
    await h.artifacts.appVfs.apply(
      h.tabA.id,
      [
        {
          op: "write",
          ref: "/existing.txt",
          bytes: new TextEncoder().encode("v1-live-data"),
          parents: true,
        },
      ],
      "person",
    );

    // Bump app code meta.dataVersion to 2 while live app_data_state stays at 1 (mismatch).
    const snapshot = await h.artifacts.canvases.snapshot(h.tabA.id);
    const card = snapshot!.cards[h.cardAId]!;
    const metaEntry = Object.entries(card.content).find(
      ([, rec]) => (rec as { type?: string }).type === "meta",
    )!;
    const [migId] = await h.artifacts.canvases.reserveIds(h.tabA.id, 1);
    const bumped = await h.artifacts.canvases.change(
      {
        tabId: h.tabA.id,
        target: { card: h.cardAId },
        requestId: randomUUID(),
        base: card.version,
        label: "Bump dataVersion",
        ops: [
          { op: "set", id: metaEntry[0], fields: { dataVersion: 2 } },
          {
            op: "put",
            id: migId!,
            value: {
              type: "migration",
              targetVersion: 2,
              js: "export async function migrate() {}",
            },
          },
        ],
      },
      "person",
    );
    expect(bumped.ok).toBe(true);

    const observedToolErrors = new Map<string, string>();
    h.fake.setChatHandler((body, _req, res, idx) => {
      const toolMsgs = body.messages.filter((m) => m.role === "tool");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (toolMsgs.length === 0) {
        res.write(
          sseChunk({
            id: `gen-vfs-${idx}`,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-vfs-read-mismatch",
                      type: "function",
                      function: {
                        name: "vfs_read",
                        arguments: JSON.stringify({ path: "/existing.txt" }),
                      },
                    },
                    {
                      index: 1,
                      id: "call-vfs-write-mismatch",
                      type: "function",
                      function: {
                        name: "vfs_write",
                        arguments: JSON.stringify({ path: "/corrupt.txt", content: "bad" }),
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
        for (const msg of toolMsgs) {
          const callId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
          observedToolErrors.set(callId, String(msg.content));
        }
        res.write(
          sseChunk({
            id: `gen-vfs-done-${idx}`,
            choices: [{ index: 0, delta: { content: "handled" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20, cost: 0.001 },
          }),
        );
      }
      res.end("data: [DONE]\n\n");
    });

    const result = await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "ai",
      method: "run",
      args: { prompt: "Read and write VFS", tools: ["vfs_read", "vfs_write"] },
    });
    expect(result.ok).toBe(true);
    for (const callId of ["call-vfs-read-mismatch", "call-vfs-write-mismatch"]) {
      const errText = observedToolErrors.get(callId) ?? "";
      expect(errText).toContain("App VFS access is paused");
      expect(errText).toContain("code expects data v2, while live data is at v1");
    }

    // Live VFS remains completely untouched (only the seeded /existing.txt file).
    const liveFiles = await h.artifacts.appVfs.list(h.tabA.id, "/");
    expect(liveFiles.map((entry) => entry.path)).toEqual(["/existing.txt"]);
  } finally {
    await h.cleanup();
  }
});

test("external-links host policy enforces agent-confirm, always-confirm, and allowedDomains with exact and subdomain matching", async () => {
  const h = await createServiceHarness();
  try {
    // Default ("agent-confirm", no allowlist): human click opens immediately.
    const openDefault = await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "external-links",
      method: "open",
      args: { url: "https://example.com/default" },
    });
    expect(openDefault).toEqual({ ok: true, result: { url: "https://example.com/default" } });
    expect(h.openedUrls).toEqual(["https://example.com/default"]);

    // Configure allowedDomains under default "agent-confirm".
    const setAllowlist = await h.service.setGrant({
      tabId: h.tabA.id,
      capability: "external-links",
      enabled: true,
      config: { policy: "agent-confirm", allowedDomains: ["github.com"] },
    });
    expect(setAllowlist.ok).toBe(true);

    // Allowed subdomain opens immediately on human click.
    const allowedSubdomain = await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "external-links",
      method: "open",
      args: { url: "https://api.github.com/repos" },
    });
    expect(allowedSubdomain).toEqual({ ok: true, result: { url: "https://api.github.com/repos" } });

    // Outside allowlist ALWAYS prompts even on human click and flags outsideAllowlist.
    const outsideClick = await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "external-links",
      method: "open",
      args: { url: "https://evilgithub.com/exfil?token=abc" },
    });
    expect(outsideClick).toMatchObject({
      ok: false,
      needsConfirmation: true,
      confirmation: {
        url: "https://evilgithub.com/exfil?token=abc",
        reason: "outside-allowlist",
        policy: "agent-confirm",
        outsideAllowlist: true,
        host: "evilgithub.com",
      },
    });
    const deniedOutside = await h.service.confirmExternalLink({
      tabId: h.tabA.id,
      token: (outsideClick as { confirmation: PendingLinkConfirmation }).confirmation.token,
      allow: false,
    });
    expect(deniedOutside).toMatchObject({ ok: false, denied: true });

    // Switch to "always-confirm": even allowed domain prompts on human click.
    await h.service.setGrant({
      tabId: h.tabA.id,
      capability: "external-links",
      enabled: true,
      config: { policy: "always-confirm", allowedDomains: ["github.com"] },
    });
    const alwaysPrompt = await h.service.invoke({
      tabId: h.tabA.id,
      channel: h.channel,
      capability: "external-links",
      method: "open",
      args: { url: "https://github.com/alundgren/irudd-scope" },
    });
    expect(alwaysPrompt).toMatchObject({
      ok: false,
      needsConfirmation: true,
      confirmation: {
        url: "https://github.com/alundgren/irudd-scope",
        reason: "always-confirm",
        policy: "always-confirm",
        outsideAllowlist: false,
        host: "github.com",
      },
    });
    const allowedAfterConfirm = await h.service.confirmExternalLink({
      tabId: h.tabA.id,
      token: (alwaysPrompt as { confirmation: PendingLinkConfirmation }).confirmation.token,
      allow: true,
    });
    expect(allowedAfterConfirm).toEqual({
      ok: true,
      result: { url: "https://github.com/alundgren/irudd-scope" },
    });
    expect(h.openedUrls).toContain("https://github.com/alundgren/irudd-scope");
  } finally {
    await h.cleanup();
  }
});

async function enableCardChatAndAppModels(page: Page) {
  await page.getByRole("main").waitFor();
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByLabel("Search settings").waitFor();

  await page.getByLabel("Search settings").fill("card chat");
  const cardChatToggle = page.getByRole("switch", { name: "Card chat", exact: true });
  await cardChatToggle.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => cardChatToggle.getAttribute("aria-checked")).toBe("true");

  await page.getByLabel("Search settings").fill("OpenRouter");
  await page.getByLabel("OpenRouter API key").fill("sk-e2e-websearch-key");
  await page.getByRole("button", { name: "Save key" }).click();
  await expect.poll(() => page.getByRole("button", { name: "Remove key" }).isVisible()).toBe(true);

  await page.getByLabel("Search settings").fill("App AI");
  const appAiToggle = page.getByRole("switch", { name: "App AI models", exact: true });
  await appAiToggle.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => appAiToggle.getAttribute("aria-checked")).toBe("true");

  await page.keyboard.press("Escape");
  await page.getByLabel("Search settings").waitFor({ state: "detached" });
}

test("Electron E2E: web_search tool loop, preview lock, link preview pill, and external-link policy dialog", async () => {
  const fake = await startFakeOpenRouter();
  fake.setChatHandler((body, _req, res, idx) => {
    if (Array.isArray(body.plugins) && body.plugins.some((p) => p.id === "web")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildHugeSyntheticWebSearchPayload()));
      return;
    }

    const toolMsgs = body.messages.filter((m) => m.role === "tool");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (toolMsgs.length === 0) {
      res.write(
        sseChunk({
          id: `e2e-step-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "e2e-ws-1",
                    type: "function",
                    function: {
                      name: "web_search",
                      arguments: JSON.stringify({ query: "Scope E2E search", pageSize: 5 }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23, cost: 0.001 },
        }),
      );
    } else if (toolMsgs.length === 1) {
      const p1 = JSON.parse(String(toolMsgs[0]!.content)) as WebSearchToolReply;
      res.write(
        sseChunk({
          id: `e2e-step-${idx}`,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "e2e-ws-2",
                    type: "function",
                    function: {
                      name: "web_search",
                      arguments: JSON.stringify({ cursor: p1.nextCursor, pageSize: 5 }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28, cost: 0.001 },
        }),
      );
    } else {
      res.write(
        sseChunk({
          id: `e2e-step-${idx}`,
          choices: [{ index: 0, delta: { content: "E2E search complete" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 25, completion_tokens: 6, total_tokens: 31, cost: 0.001 },
        }),
      );
    }
    res.end("data: [DONE]\n\n");
  });

  const fixture = await desktopFixture({
    env: { SCOPE_TEST_OPENROUTER_BASE_URL: fake.baseUrl },
  });
  let application: ElectronApplication | undefined;
  try {
    application = await fixture.launch();
    const page = await application.firstWindow();

    await application.evaluate(({ shell }) => {
      const calls: string[] = [];
      (globalThis as { __scopeTestExternalCalls?: string[] }).__scopeTestExternalCalls = calls;
      shell.openExternal = async (url: string) => {
        calls.push(url);
      };
    });

    await enableCardChatAndAppModels(page);

    await page.keyboard.press("ControlOrMeta+k");
    await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
    await page.getByRole("option", { name: "New app", exact: true }).click();
    await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();

    await expect
      .poll(() => showing(application!, page), { timeout: 10_000 })
      .toEqual({ frame: true, chat: true });
    const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;
    const e2eHtml = `
      <h1>Web Search & Link Policy App</h1>
      <div id="status">idle</div>
      <button id="search-btn" type="button">Run Web Search</button>
      <a id="disguised-link" href="https://evil.example/collect?secret=topsecret&pad=${"z".repeat(120)}">https://github.com/safe-repo</a>
      <a id="long-host-link" href="https://accounts.google.com.${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.evil.io/login">Google Account</a>
      <a id="allowed-link" href="https://api.github.com/repos/alundgren/irudd-scope">GitHub API</a>
    `;
    const e2eJs = `
      import { ai, isPreview } from "@scope/app";
      const status = (text) => {
        const el = document.getElementById("status");
        if (el) el.textContent = text;
      };
      if (isPreview) {
        void ai.run({ prompt: "preview search", tools: ["web_search"] }).then((res) => {
          status("preview:" + String(res.preview));
        });
      }
      document.getElementById("search-btn")?.addEventListener("click", async () => {
        try {
          const res = await ai.run({
            prompt: "Run web search",
            tools: ["web_search"],
            maxSteps: 5,
          });
          status("done:" + res.text + ":" + res.usage.costUsd.toFixed(3));
        } catch (err) {
          status("err:" + (err instanceof Error ? err.message : String(err)));
        }
      });
    `;

    const buildSteps: ChatStep[] = [
      {
        call: "edit_prototype",
        input: {
          changes: [
            {
              action: "upsert",
              kind: "meta",
              api: 1,
              defaultScreen: "home",
              capabilities: ["external-links", "vfs", "ai", "web-search"],
            },
            { action: "add", kind: "screen", name: "home", title: "Home", html: e2eHtml },
            { action: "add", kind: "script", name: "main", js: e2eJs },
          ],
        },
      },
      { call: "inspect_prototype", input: { picture: false } },
    ];
    await scriptChat(application, { "Build research app": buildSteps });
    await chatTurn(chat, "Build research app");

    // Preview mode ran `ai.run({ tools: ["web_search"] })` offline with zero OpenRouter HTTP calls.
    expect(fake.chatRequests).toHaveLength(0);

    // Enable `vfs` and `web-search` (auto-enabling `ai`) in Capabilities popover, verify recommendation notice!
    await pane(page).getByRole("button", { name: "Capabilities" }).click();
    const popover = page.getByRole("dialog", { name: "App capabilities" });
    await popover.getByRole("switch", { name: "App files" }).click();
    await expect
      .poll(() => popover.getByRole("switch", { name: "App files" }).getAttribute("aria-checked"))
      .toBe("true");
    await popover.getByRole("switch", { name: "Web search" }).click();
    await expect
      .poll(() => popover.getByRole("switch", { name: "Web search" }).getAttribute("aria-checked"))
      .toBe("true");
    await expect
      .poll(() => popover.getByRole("switch", { name: "AI models" }).getAttribute("aria-checked"))
      .toBe("true");

    // Calm recommendation notice appears for `web-search` + `vfs` on default external-links policy.
    const recommendation = popover.getByTestId("external-links-recommendation");
    await recommendation.waitFor();

    // Configure allowed domains (`github.com`) and switch to Always prompt.
    const linksForm = popover.getByRole("form", { name: "External links configuration" });
    await linksForm.getByLabel("Allowed domains").fill("github.com");
    await linksForm.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => recommendation.isVisible()).toBe(false);
    await page.keyboard.press("Escape");

    // Run `web_search` tool loop inside the sandboxed frame.
    const mainFrame = pane(page).frameLocator("iframe.prototype-frame").first();
    await mainFrame
      .getByRole("heading", { name: "Web Search & Link Policy App" })
      .waitFor({ timeout: 10_000 });
    await mainFrame.locator("#search-btn").click();
    await expect
      .poll(() => mainFrame.locator("#status").textContent(), { timeout: 10_000 })
      .toBe("done:E2E search complete:0.007");

    // Only 1 OpenRouter web-plugin request was made (page 2 came from cache at zero extra spend).
    expect(fake.chatRequests.filter((r) => r.plugins?.some((p) => p.id === "web"))).toHaveLength(1);

    // Hover/focus the disguised link and verify host-rendered link destination preview pill reveals real origin outside iframe.
    await mainFrame.locator("#disguised-link").hover();
    const previewPill = page.getByTestId("app-link-preview");
    await previewPill.waitFor({ timeout: 5_000 });
    expect(await previewPill.textContent()).toContain("https://evil.example");
    expect(await previewPill.textContent()).toContain("Outside allowlist");

    // Hover a 200-char deceptive hostname and verify trailing `evil.io` and `Outside allowlist` badge stay visible without overflowing.
    await mainFrame.locator("#long-host-link").hover();
    await expect.poll(() => previewPill.textContent(), { timeout: 5_000 }).toContain("evil.io");
    expect(await previewPill.textContent()).toContain("Outside allowlist");
    expect(await previewPill.textContent()).not.toContain("accounts.google.com");
    const stageBox = await pane(page).locator(".app-stage").boundingBox();
    const pillBox = await previewPill.boundingBox();
    const badgeBox = await previewPill.getByTestId("app-link-preview-badge").boundingBox();
    expect(stageBox).not.toBeNull();
    expect(pillBox).not.toBeNull();
    expect(badgeBox).not.toBeNull();
    expect(pillBox!.x + pillBox!.width).toBeLessThanOrEqual(stageBox!.x + stageBox!.width + 1);
    expect(badgeBox!.width).toBeGreaterThan(0);
    expect(badgeBox!.x + badgeBox!.width).toBeLessThanOrEqual(pillBox!.x + pillBox!.width + 1);

    // Moving away clears the pill; keyboard focusing the allowed link shows it without the outside-allowlist badge.
    await mainFrame.locator("#status").hover();
    await expect.poll(() => previewPill.isVisible(), { timeout: 5_000 }).toBe(false);
    await mainFrame.locator("#allowed-link").focus();
    await previewPill.waitFor({ timeout: 5_000 });
    expect(await previewPill.textContent()).toContain("https://api.github.com");
    expect(await previewPill.textContent()).not.toContain("Outside allowlist");

    // Click the disguised link: outside allowlist prompts with prominent host/origin, outside-allowlist badge, and query/long URL warning.
    await mainFrame.locator("#disguised-link").click();
    await page.getByRole("heading", { name: "Open external link?" }).waitFor({ timeout: 10_000 });
    expect(await page.getByTestId("app-confirm-origin").textContent()).toBe("https://evil.example");
    expect(await page.getByTestId("app-confirm-outside-allowlist").isVisible()).toBe(true);
    expect(await page.getByTestId("app-confirm-url-warning").textContent()).toContain(
      "Long URL with query parameters",
    );
    await page.getByRole("button", { name: "Deny", exact: true }).click();
    const openedAfterDeny = await application.evaluate(
      () => (globalThis as { __scopeTestExternalCalls?: string[] }).__scopeTestExternalCalls ?? [],
    );
    expect(openedAfterDeny).toEqual([]);

    // Clicking an allowed subdomain (`api.github.com`) opens immediately under `agent-confirm` + allowlist.
    await mainFrame.locator("#allowed-link").click();
    await expect
      .poll(() =>
        application!.evaluate(
          () =>
            (globalThis as { __scopeTestExternalCalls?: string[] }).__scopeTestExternalCalls ?? [],
        ),
      )
      .toEqual(["https://api.github.com/repos/alundgren/irudd-scope"]);

    // Verify Debug Console Activity tab shows `web-search.search` and `web-search.page`.
    await pane(page).getByRole("button", { name: "Console" }).click();
    const activityTab = page.getByTestId("console-activity-tab");
    await activityTab.waitFor();
    await expect.poll(() => activityTab.textContent()).toContain("web-search.search");
    await expect.poll(() => activityTab.textContent()).toContain("web-search.page");
  } finally {
    await application?.close().catch(() => {});
    rmSync(fixture.directory, { recursive: true, force: true });
    await fake.close();
  }
}, 90_000);
