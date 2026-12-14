import { expect, test, vi } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BrowserWindow } from "electron";
import type { ElectronApplication, Page } from "@playwright/test";
import { decodeLocalConnection, ScopeError } from "@irudd-scope/protocol";
import { ScopeClient } from "@irudd-scope/protocol/client";
import { appFrameName } from "../apps/desktop/src/capabilities/contract.ts";
import { AppCapabilitiesService } from "../apps/desktop/src/capabilities/service.ts";
import type { Tab } from "../apps/desktop/src/workspace/contract.ts";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { startHub } from "../apps/hub/src/server.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { pane } from "./canvas-fixture.ts";
import {
  chatSeen,
  chatTurn,
  scriptChat,
  showing,
  type ChatStep,
} from "./canvas-prototype-fixture.ts";

const homeHtml = `
  <h1>WebMCP Live App</h1>
  <div id="mc-shared"></div>
  <div id="status">idle</div>
  <ui-field>
    <ui-field-label>Note title</ui-field-label>
    <ui-input><input id="note-title" value="Initial" /></ui-input>
  </ui-field>
  <ui-button><button id="save-note-btn" type="button">Save note</button></ui-button>
  <ui-button data-agent-confirm="Deletes every saved note">
    <button id="delete-all-btn" type="button" data-agent-confirm="Deletes every saved note">Delete all</button>
  </ui-button>
  <ui-button><button id="open-doc-btn" type="button">Open external doc</button></ui-button>
  <ui-button><button id="open-win-btn" type="button">Open inspector window</button></ui-button>
`;

const settingsHtml = `
  <h1>Settings Screen</h1>
  <ui-switch id="dark-mode" aria-label="Dark mode"></ui-switch>
`;

const inspectorHtml = `
  <h1>Inspector Window</h1>
  <div id="win-status">win-idle</div>
  <ui-button><button id="win-btn" type="button">Window ping button</button></ui-button>
`;

const appScript = `
  import { openExternal, vfs, windows } from "@scope/app";

  const setStatus = (text) => {
    const el = document.getElementById("status");
    if (el) el.textContent = text;
  };

  const sharedEl = document.getElementById("mc-shared");
  if (sharedEl) {
    sharedEl.textContent =
      navigator.modelContext && navigator.modelContext === document.modelContext
        ? "shared-ok"
        : "shared-mismatch";
  }

  if (windows.window.openerId !== null) {
    document.getElementById("win-btn")?.addEventListener("click", () => {
      const el = document.getElementById("win-status");
      if (el) el.textContent = "win-clicked";
    });
    void navigator.modelContext.registerTool({
      name: "win_ping",
      description: "Ping the floating inspector window",
      inputSchema: {
        type: "object",
        properties: { label: { type: "string" } },
      },
      execute: (args) => {
        const el = document.getElementById("win-status");
        if (el) el.textContent = "ping:" + (args?.label ?? "default");
        return { windowId: windows.window.id, pong: args?.label ?? "default" };
      },
    });
  } else {
    void navigator.modelContext.registerTool({
      name: "create_summary",
      description: "Write a summary note to VFS",
      inputSchema: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
      execute: async (args) => {
        const text = String(args?.summary ?? "");
        const entry = await vfs.writeText("/notes/summary.md", text, { parents: true });
        setStatus("summary-saved:" + text);
        return { path: entry.path, version: entry.version };
      },
    });
    // Invalid tool name should be rejected by host without breaking valid tools.
    void navigator.modelContext.registerTool({
      name: "bad name!",
      description: "Invalid name must be rejected",
      execute: () => ({ shouldNotRun: true }),
    });
  }

  document.getElementById("save-note-btn")?.addEventListener("click", async () => {
    const title = document.getElementById("note-title")?.value ?? "";
    try {
      await vfs.writeText("/notes/a.md", "Title: " + title, { parents: true });
      setStatus("saved:" + title);
    } catch (error) {
      setStatus("save-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });

  document.getElementById("delete-all-btn")?.addEventListener("click", () => {
    setStatus("deleted-all");
  });

  document.getElementById("open-doc-btn")?.addEventListener("click", async () => {
    try {
      const res = await openExternal("https://example.com/live-drive-doc");
      setStatus("doc-opened:" + res.url);
    } catch (error) {
      setStatus("doc-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });

  document.getElementById("open-win-btn")?.addEventListener("click", async () => {
    const opened = await windows.open({ screen: "inspector", title: "Inspector" });
    setStatus("win-opened:" + opened.id);
  });
`;

async function enableCardChat(page: Page) {
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByLabel("Search settings").waitFor();
  await page.getByLabel("Search settings").fill("card chat");
  const toggle = page.getByRole("switch", { name: "Card chat", exact: true });
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
  await page.keyboard.press("Escape");
  await page.getByLabel("Search settings").waitFor({ state: "detached" });
}

async function openNewApp(page: Page, title: string): Promise<string> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
  await page.getByRole("option", { name: "New app", exact: true }).click();
  await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();
  const tabId = (await page
    .getByRole("tab", { name: "Untitled app", selected: true })
    .getAttribute("id"))!.slice(4);
  const nameInput = pane(page).getByLabel("App name");
  await nameInput.fill(title);
  await nameInput.press("Enter");
  await expect.poll(() => page.getByRole("tab", { name: title, selected: true }).count()).toBe(1);
  return tabId;
}

async function runChatScript(
  application: ElectronApplication,
  chat: Page,
  prompt: string,
  steps: ChatStep[],
) {
  const beforeCount = (await chatSeen(application)).answers.length;
  await scriptChat(application, { [prompt]: steps });
  await chatTurn(chat, prompt);
  const seen = await chatSeen(application);
  return seen.answers.slice(beforeCount);
}

function readDbRows<T>(dbPath: string, query: string, ...params: unknown[]): T[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(query).all(...(params as [])) as T[];
  } finally {
    db.close();
  }
}

test("WebMCP registry, live UI driving (chat + HTTP/CLI + hub), causal tracing, and CLI VFS", async () => {
  const fixture = await desktopFixture({ hideInitialPrompts: true });
  const application = await fixture.launch();

  try {
    await application.evaluate(({ shell }) => {
      const calls: string[] = [];
      Object.assign(globalThis, { __scopeTestExternalCalls: calls });
      shell.openExternal = async (url: string) => {
        calls.push(url);
      };
    });

    const page = await application.firstWindow();
    const client = await fixture.connect();
    const scopeDbPath = join(fixture.settingsDirectory, "artifacts", "scope.db");

    const tabId = await openNewApp(page, "WebMCP Notes");
    await enableCardChat(page);
    expect(await showing(application, page)).toEqual({ frame: true, chat: true });
    const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;

    await runChatScript(application, chat, "Build WebMCP app", [
      {
        call: "edit_prototype",
        input: {
          changes: [
            {
              action: "upsert",
              kind: "meta",
              api: 1,
              defaultScreen: "home",
              capabilities: ["external-links", "windows", "vfs"],
            },
            { action: "add", kind: "screen", name: "home", title: "Home", html: homeHtml },
            {
              action: "add",
              kind: "screen",
              name: "settings",
              title: "Settings",
              html: settingsHtml,
            },
            {
              action: "add",
              kind: "screen",
              name: "inspector",
              title: "Inspector",
              html: inspectorHtml,
            },
            { action: "add", kind: "script", name: "app", js: appScript },
          ],
        },
      },
      { say: "Built WebMCP app." },
    ]);

    const mainFrame = pane(page).frameLocator("iframe.prototype-frame");
    await expect
      .poll(() => mainFrame.locator("#mc-shared").textContent(), { timeout: 15_000 })
      .toBe("shared-ok");

    // 1. Discover app + WebMCP tools via POST /v1/apps, CLI, and forwarding hub
    const listed = await client.apps({ action: "list" });
    expect(listed.type).toBe("list");
    if (listed.type !== "list") throw new Error("Expected list reply");
    const appSummary = listed.apps.find((entry) => entry.tabId === tabId);
    expect(appSummary).toBeDefined();
    expect(appSummary!.title).toBe("WebMCP Notes");
    expect(appSummary!.mounted).toBe(true);
    expect(appSummary!.capabilities.vfs).toBe(false);

    const cliList = JSON.parse((await fixture.cli("app", "list")).stdout) as {
      type: string;
      apps: { tabId: string; title: string }[];
    };
    expect(cliList.type).toBe("list");
    expect(cliList.apps.some((entry) => entry.tabId === tabId)).toBe(true);

    // Forwarding hub relays POST /v1/apps without storing app state
    const conn = decodeLocalConnection(JSON.parse(await readFile(fixture.connectionFile, "utf8")));
    const hub = await startHub({ endpoint: conn.endpoint, token: conn.token, port: 0 });
    try {
      const hubClient = new ScopeClient(hub.url, conn.token);
      await expect
        .poll(
          async () => {
            const res = await hubClient.apps({ action: "tools", tabId });
            if (res.type !== "tools") return [];
            return res.windows.find((w) => w.windowId === "main")?.tools.map((t) => t.name) ?? [];
          },
          { timeout: 10_000 },
        )
        .toEqual(
          expect.arrayContaining([
            "ui_snapshot",
            "ui_query",
            "ui_act",
            "ui_navigate",
            "app_create_summary",
          ]),
        );
      const viaHub = await hubClient.apps({ action: "tools", tabId });
      if (viaHub.type !== "tools") throw new Error("Expected tools reply");
      const mainNames = viaHub.windows.find((w) => w.windowId === "main")!.tools.map((t) => t.name);
      expect(mainNames.some((n) => n.includes("bad name"))).toBe(false);
    } finally {
      await hub.close();
    }

    // 2. CLI/HTTP VFS is denied (403 + logged denied) while vfs capability is off
    await expect(client.apps({ action: "vfs", tabId, vfs: { op: "list" } })).rejects.toMatchObject({
      status: 403,
    });
    const deniedVfsLogs = readDbRows<{ actor: string; status: string; capability: string }>(
      scopeDbPath,
      "SELECT actor, status, capability FROM app_capability_log WHERE tab_id = ? AND capability = 'vfs' AND actor = 'cli'",
      tabId,
    );
    expect(deniedVfsLogs.some((row) => row.status === "denied")).toBe(true);

    // Enable `vfs` grant through the Capabilities popover
    await pane(page)
      .getByRole("button", { name: /Capabilities/i })
      .click();
    const vfsSwitch = page.getByRole("switch", { name: "App files" });
    await vfsSwitch.waitFor();
    await vfsSwitch.click();
    await expect.poll(() => vfsSwitch.getAttribute("aria-checked")).toBe("true");
    await page.keyboard.press("Escape");

    // 3. CLI `irudd-scope app vfs` writes, patches, reads, greps with author: "cli"
    const cliWrite = JSON.parse(
      (await fixture.cli("app", "vfs", tabId, "write", "/cli/hello.md", "Hello CLI world")).stdout,
    ) as { type: string; result: { path: string; version: number } };
    expect(cliWrite.type).toBe("vfs");
    expect(cliWrite.result.path).toBe("/cli/hello.md");

    const cliPatch = JSON.parse(
      (
        await fixture.cli(
          "app",
          "vfs",
          tabId,
          "patch",
          "/cli/hello.md",
          "--old",
          "world",
          "--new",
          "Scope",
        )
      ).stdout,
    ) as { result: { replacements: number } };
    expect(cliPatch.result.replacements).toBe(1);

    const cliRead = JSON.parse(
      (await fixture.cli("app", "vfs", tabId, "read", "/cli/hello.md")).stdout,
    ) as { result: { text: string } };
    expect(cliRead.result.text).toContain("Hello CLI Scope");

    const cliGrep = JSON.parse(
      (await fixture.cli("app", "vfs", tabId, "grep", "CLI Scope", "/cli")).stdout,
    ) as { result: { matches: { path: string }[] } };
    expect(cliGrep.result.matches).toHaveLength(1);

    const cliRevisions = readDbRows<{ author: string; path: string }>(
      scopeDbPath,
      "SELECT author, path FROM app_vfs_revisions WHERE tab_id = ? AND path = '/cli/hello.md'",
      tabId,
    );
    expect(cliRevisions.length).toBeGreaterThanOrEqual(2);
    expect(cliRevisions.every((r) => r.author === "cli")).toBe(true);

    // 4. Built-in chat `use_app` drives live UI (act + navigate + call_tool) with causal tracing
    const driveAnswers = await runChatScript(application, chat, "Drive live app via chat", [
      { call: "use_app", input: { action: "list_tools" } },
      { call: "use_app", input: { action: "snapshot" } },
      {
        call: "use_app",
        input: {
          action: "act",
          steps: [
            { ref: "Note title", action: "setValue", args: ["Driven Title"] },
            { ref: "Save note", action: "press" },
          ],
        },
      },
      { call: "use_app", input: { action: "navigate", screen: "settings" } },
      { call: "use_app", input: { action: "navigate", screen: "home" } },
      {
        call: "use_app",
        input: {
          action: "call_tool",
          tool: "app_create_summary",
          args: { summary: "Chat summary" },
        },
      },
      { say: "Driven!" },
    ]);
    expect(driveAnswers).toHaveLength(6);
    for (const ans of driveAnswers) {
      expect(ans.ok, `${ans.tool} failed: ${ans.text}`).toBe(true);
    }
    await expect
      .poll(() => mainFrame.locator("#status").textContent(), { timeout: 10_000 })
      .toBe("summary-saved:Chat summary");

    // Verify causal tracing: ui_act (agent:claude) and downstream vfs.write (app) share the same cause_id
    const causalRows = readDbRows<{
      actor: string;
      capability: string;
      method: string;
      args: string;
      cause_id: string | null;
    }>(
      scopeDbPath,
      "SELECT actor, capability, method, args, cause_id FROM app_capability_log WHERE tab_id = ? AND cause_id LIKE 'drive-%' ORDER BY id ASC",
      tabId,
    );
    const uiActRow = causalRows.find((r) => r.capability === "ui" && r.method === "ui_act");
    expect(uiActRow?.cause_id).toBeTruthy();
    const downstreamVfsWrite = causalRows.find(
      (r) =>
        r.capability === "vfs" &&
        r.method === "write" &&
        r.args.includes("/notes/a.md") &&
        r.cause_id === uiActRow!.cause_id,
    );
    expect(downstreamVfsWrite).toBeDefined();
    expect(downstreamVfsWrite!.actor).toBe("app");

    const customToolRow = causalRows.find(
      (r) => r.capability === "ui" && r.method === "app_create_summary",
    );
    expect(customToolRow?.cause_id).toBeTruthy();
    const summaryVfsWrite = causalRows.find(
      (r) =>
        r.capability === "vfs" &&
        r.method === "write" &&
        r.args.includes("/notes/summary.md") &&
        r.cause_id === customToolRow!.cause_id,
    );
    expect(summaryVfsWrite).toBeDefined();

    // Verify Debug Console UI & Errors tab displays live drive trace
    await pane(page).getByRole("button", { name: "Console" }).click();
    await page.getByRole("tab", { name: /UI & Errors/ }).click();
    const traceEl = page.getByTestId("console-drive-trace");
    await expect.poll(() => traceEl.textContent()).toContain("ui_act");
    await expect.poll(() => traceEl.textContent()).toContain("app_create_summary");
    await expect.poll(() => traceEl.textContent()).toContain(uiActRow!.cause_id!);

    // 5. Floating window tool scoping & driving
    await mainFrame.locator("#open-win-btn").click();
    await expect
      .poll(() => mainFrame.locator("#status").textContent(), { timeout: 10_000 })
      .toContain("win-opened:");
    let floatingWindowId = "";
    await expect
      .poll(
        async () => {
          const res = await client.apps({ action: "tools", tabId });
          if (res.type !== "tools") return "";
          const win = res.windows.find(
            (w) => w.windowId !== "main" && w.tools.some((t) => t.name === "app_win_ping"),
          );
          floatingWindowId = win?.windowId ?? "";
          return floatingWindowId;
        },
        { timeout: 15_000 },
      )
      .not.toBe("");

    const toolsWithFloat = await client.apps({ action: "tools", tabId });
    if (toolsWithFloat.type !== "tools") throw new Error("Expected tools reply");
    const mainTools = toolsWithFloat.windows.find((w) => w.windowId === "main")!.tools;
    const floatTools = toolsWithFloat.windows.find((w) => w.windowId === floatingWindowId)!.tools;
    expect(mainTools.some((t) => t.name === "app_win_ping")).toBe(false);
    expect(floatTools.some((t) => t.name === "app_create_summary")).toBe(false);
    expect(floatTools.some((t) => t.name === "app_win_ping")).toBe(true);

    const floatDrive = await client.apps({
      action: "drive",
      tabId,
      windowId: floatingWindowId,
      drive: "call_tool",
      tool: "app_win_ping",
      args: { label: "from-cli" },
    });
    expect(floatDrive.type).toBe("drive");
    if (floatDrive.type !== "drive") throw new Error("Expected drive reply");
    expect(floatDrive.result).toEqual({ windowId: floatingWindowId, pong: "from-cli" });

    // Close the floating window and verify its WebMCP tools are cleaned up
    await page.getByRole("button", { name: "Close app window" }).click();
    await expect
      .poll(
        async () => {
          const res = await client.apps({ action: "tools", tabId });
          if (res.type !== "tools") return -1;
          return res.windows.length;
        },
        { timeout: 10_000 },
      )
      .toBe(1);
    expect(await showing(application, page)).toEqual({ frame: true, chat: true });

    // 6. data-agent-confirm (Deny -> Allow -> Stop), single-driver lock, and edit_prototype code-edit lock
    const denyDrivePromise = client.apps({
      action: "drive",
      tabId,
      drive: "act",
      steps: [{ ref: "Delete all", action: "press" }],
    });

    await page.getByTestId("app-live-drive-banner").waitFor();
    await expect
      .poll(() => page.getByTestId("app-live-drive-banner").textContent())
      .toContain("Agent is driving this app");
    await expect
      .poll(() => page.getByTestId("app-drive-confirm-prompt").textContent())
      .toContain("Deletes every saved note");

    // Concurrent second drive fails immediately with 409 single-driver lock
    await expect(client.apps({ action: "drive", tabId, drive: "snapshot" })).rejects.toMatchObject({
      status: 409,
    });

    // edit_prototype is refused while live drive is active
    const refusedEditAnswers = await runChatScript(application, chat, "Try edit during drive", [
      {
        call: "edit_prototype",
        input: {
          changes: [{ action: "upsert", kind: "meta", colorScheme: "dark" }],
        },
      },
      { say: "Edit attempted." },
    ]);
    expect(refusedEditAnswers).toHaveLength(1);
    expect(refusedEditAnswers[0]!.ok).toBe(false);
    expect(refusedEditAnswers[0]!.text).toMatch(
      /Cannot edit this app's code while a live UI drive is running/,
    );

    // Click Deny -> act returns ok: false and status unchanged
    await page.getByTestId("app-drive-confirm-deny").click();
    const deniedReply = await denyDrivePromise;
    expect(deniedReply.type).toBe("drive");
    if (deniedReply.type !== "drive") throw new Error("Expected drive reply");
    expect((deniedReply.result as { ok?: boolean }).ok).toBe(false);
    expect(await mainFrame.locator("#status").textContent()).not.toBe("deleted-all");

    // Trigger Delete all again and click Allow -> executes!
    const allowDrivePromise = client.apps({
      action: "drive",
      tabId,
      drive: "act",
      steps: [{ ref: "Delete all", action: "press" }],
    });
    await page.getByTestId("app-drive-confirm-allow").waitFor();
    await page.getByTestId("app-drive-confirm-allow").click();
    const allowedReply = await allowDrivePromise;
    if (allowedReply.type !== "drive") throw new Error("Expected drive reply");
    expect((allowedReply.result as { ok?: boolean }).ok).toBe(true);
    await expect
      .poll(() => mainFrame.locator("#status").textContent(), { timeout: 10_000 })
      .toBe("deleted-all");

    // Trigger Delete all a 3rd time and click Stop -> aborts immediately with 409!
    const stopDriveOutcome = client
      .apps({
        action: "drive",
        tabId,
        drive: "act",
        steps: [{ ref: "Delete all", action: "press" }],
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    await page.getByTestId("app-drive-confirm-prompt").waitFor();
    await page.getByTestId("app-live-drive-stop").click();
    const stopError = await stopDriveOutcome;
    expect(stopError).toBeInstanceOf(ScopeError);
    expect((stopError as ScopeError).status).toBe(409);
    await expect.poll(() => page.getByTestId("app-live-drive-banner").count()).toBe(0);

    // 7. Option A external-link prompt triggers during CLI live drive (no chat turn active)
    const linkDrivePromise = client.apps({
      action: "drive",
      tabId,
      drive: "act",
      steps: [{ ref: "Open external doc", action: "press" }],
    });
    await page.getByRole("heading", { name: "Open external link?" }).waitFor();
    await page.getByRole("button", { name: "Allow", exact: true }).click();
    const linkReply = await linkDrivePromise;
    expect(linkReply.type).toBe("drive");
    await expect
      .poll(() => mainFrame.locator("#status").textContent(), { timeout: 10_000 })
      .toBe("doc-opened:https://example.com/live-drive-doc");

    const externalCalls = await application.evaluate(
      () => (globalThis as { __scopeTestExternalCalls?: string[] }).__scopeTestExternalCalls ?? [],
    );
    expect(externalCalls).toContain("https://example.com/live-drive-doc");

    // 8. CLI `drive snapshot` smoke check via compiled CLI binary
    const cliSnap = JSON.parse((await fixture.cli("app", "drive", tabId, "snapshot")).stdout) as {
      type: string;
      result: { label?: string }[];
    };
    expect(cliSnap.type).toBe("drive");
    expect(cliSnap.result.some((item) => item.label === "Note title")).toBe(true);
  } finally {
    await application.close();
  }
}, 90_000);

test("AppCapabilitiesService evicts stale frame registrations, requires verified drive causeId, and skips malformed tabs in listApps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-app-svc-re-register-"));
  const store = await ArtifactStore.open(dir);
  const GROUP_ID = "00000000-0000-4000-8000-000000000099";
  let service: AppCapabilitiesService | undefined;

  try {
    const validTab = await store.createAppTab({ groupId: GROUP_ID, title: "Healthy App" });
    const malformedTab = {
      ...validTab,
      id: "00000000-0000-4000-8000-0000000000aa",
      title: "Broken App",
      state: { version: 1, data: { unexpected: true } },
    };

    const sent: Array<{ channel: string; payload: unknown }> = [];
    const mainFrame: Record<string, unknown> = {
      frameTreeNodeId: 0,
      url: "scope://app/index.html",
      frames: [] as unknown[],
    };
    const makeChildFrame = (frameTreeNodeId: number, chan: string) => ({
      frameTreeNodeId,
      name: appFrameName(validTab.id, chan),
      url: "about:srcdoc",
      isDestroyed: () => false,
      parent: mainFrame,
    });
    const frameOld = makeChildFrame(21, "chan-old");
    const frameNew = makeChildFrame(22, "chan-new");
    mainFrame.frames = [frameOld, frameNew];

    const fakeWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn((channel: string, payload: unknown) => {
          sent.push({ channel, payload });
        }),
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        mainFrame,
      },
    };

    service = new AppCapabilitiesService({
      window: fakeWindow as unknown as BrowserWindow,
      artifacts: store,
      workspace: async () => ({
        version: 3,
        groups: [{ id: GROUP_ID, owner: { kind: "workspace", id: GROUP_ID } }],
        tabs: [validTab, malformedTab as unknown as Tab],
        selected: validTab.id,
      }),
      openExternal: async () => {},
    });

    // 1. Register old channel, then re-register main frame with a new channel WITHOUT unregistering first.
    await service.registerFrame({ tabId: validTab.id, channel: "chan-old", windowId: "main" });
    await service.registerFrame({ tabId: validTab.id, channel: "chan-new", windowId: "main" });

    // Late unregister of the stale channel must not evict the new channel.
    service.unregisterFrame({ tabId: validTab.id, channel: "chan-old" });

    // 2. listApps skips the malformed tab gracefully and reports the healthy tab as mounted.
    const apps = await service.listApps();
    expect(apps).toHaveLength(1);
    expect(apps[0]!.tabId).toBe(validTab.id);
    expect(apps[0]!.mounted).toBe(true);

    // 3. Starting a drive targets the NEW channel ("chan-new"), never the evicted "chan-old".
    sent.length = 0;
    const drivePromise = service.driveApp({
      tabId: validTab.id,
      actor: "cli",
      action: "snapshot",
    });
    await expect
      .poll(() =>
        sent.find(
          (m) =>
            m.channel === "scope:app-event" &&
            (m.payload as { type?: string }).type === "drive-command",
        ),
      )
      .toBeDefined();
    const cmd = sent.find(
      (m) =>
        m.channel === "scope:app-event" &&
        (m.payload as { type?: string }).type === "drive-command",
    )!.payload as {
      driveId: string;
      channel: string;
      causeId: string;
    };
    expect(cmd.channel).toBe("chan-new");

    // 4. Concurrent capability call without a matching causeId does NOT inherit activeDrive.causeId,
    // while a call tagged with the verified activeDrive.causeId records it.
    await store.appCapabilities.setGrant({
      tabId: validTab.id,
      capability: "vfs",
      enabled: true,
    });
    await service.invoke({
      tabId: validTab.id,
      channel: "chan-new",
      capability: "vfs",
      method: "list",
      args: { path: "/" },
    });
    await service.invoke({
      tabId: validTab.id,
      channel: "chan-new",
      capability: "vfs",
      method: "list",
      args: { path: "/" },
      causeId: cmd.causeId,
    });

    service.receiveDriveResult({
      tabId: validTab.id,
      driveId: cmd.driveId,
      channel: "chan-new",
      ok: true,
      result: [],
    });
    await drivePromise;

    const log = await service.readLog(validTab.id, 20);
    const vfsLogs = log.filter((entry) => entry.capability === "vfs" && entry.method === "list");
    expect(vfsLogs).toHaveLength(2);
    const causeIds = vfsLogs.map((entry) => entry.causeId);
    expect(causeIds).toContain(cmd.causeId);
    expect(causeIds).toContain(null);
  } finally {
    service?.dispose();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
