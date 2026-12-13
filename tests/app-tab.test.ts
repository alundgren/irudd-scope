import { expect, test } from "vite-plus/test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ElectronApplication, Page } from "@playwright/test";
import { desktopFixture } from "./desktop-fixture.ts";
import { cardContent, newCanvas, openCard, pane, seedContent } from "./canvas-fixture.ts";
import {
  chatSeen,
  chatTurn,
  command,
  scriptChat,
  showing,
  type ChatStep,
} from "./canvas-prototype-fixture.ts";

const homeHtml = `
  <h1>App Home</h1>
  <ui-button id="go-details"><button>Open details</button></ui-button>`;
const detailsHtml = `
  <h1>App Details</h1>
  <p>Details content</p>`;
const appScript = `
  import { navigate } from "@scope/prototype";
  document.querySelector("#go-details")?.addEventListener("click", () => navigate("details"));`;

function chatFolderPath(cardId: string, settingsDirectory: string) {
  const tag = createHash("sha256").update(settingsDirectory).digest("hex").slice(0, 8);
  return join(tmpdir(), "scope-card-chats", `${cardId}-${tag}`);
}

function queryDb<T>(settingsDirectory: string, sql: string, ...params: unknown[]): T[] {
  const db = new DatabaseSync(join(settingsDirectory, "artifacts/scope.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

function execDb(settingsDirectory: string, sql: string, ...params: unknown[]): void {
  const db = new DatabaseSync(join(settingsDirectory, "artifacts/scope.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(sql).run(...(params as never[]));
  } finally {
    db.close();
  }
}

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

async function openNewApp(page: Page) {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
  await page.getByRole("option", { name: "New app", exact: true }).click();
  await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();
  const id = (await page
    .getByRole("tab", { name: "Untitled app", selected: true })
    .getAttribute("id"))!.slice(4);
  return id;
}

async function readAppTabState(page: Page, tabId: string) {
  return page.evaluate(async (id) => {
    const ws = await window.scope.workspace();
    const tab = ws?.tabs.find((entry) => entry.id === id);
    return tab?.state.data as { cardId: string; mode: "edit" | "use" };
  }, tabId);
}

async function verifyChannelNonceFiltering(page: Page) {
  const ok = await command(page, "prototype:errors");
  expect(ok.ok).toBe(true);

  const rejected = await page.evaluate(async () => {
    const frame = document.querySelector<HTMLIFrameElement>(
      '[role="tabpanel"]:not([hidden]) iframe.prototype-frame',
    )!;
    const wrongId = crypto.randomUUID();
    const missingId = crypto.randomUUID();
    return new Promise<boolean>((resolve) => {
      let replied = false;
      const listener = (event: MessageEvent) => {
        if (
          event.source === frame.contentWindow &&
          (event.data?.id === wrongId || event.data?.id === missingId)
        ) {
          replied = true;
        }
      };
      window.addEventListener("message", listener);
      frame.contentWindow!.postMessage({ type: "prototype:errors", id: missingId }, "*");
      frame.contentWindow!.postMessage(
        { type: "prototype:errors", id: wrongId, channel: "wrong-channel-nonce" },
        "*",
      );
      setTimeout(() => {
        window.removeEventListener("message", listener);
        resolve(!replied);
      }, 300);
    });
  });
  expect(rejected).toBe(true);
}

async function verifyAppLifecycleAndChat(
  application: ElectronApplication,
  page: Page,
  settingsDir: string,
) {
  const appTabId = await openNewApp(page);
  const { cardId } = await readAppTabState(page, appTabId);
  const appPane = pane(page);
  const toolbar = appPane.getByRole("toolbar", { name: "App" });
  await toolbar.waitFor();
  await appPane.getByText("This app has no screens yet.").waitFor();

  // Editable app title syncs to tab title.
  const titleInput = toolbar.getByLabel("App name", { exact: true });
  await titleInput.fill("Daily Planner");
  await titleInput.press("Enter");
  await page.getByRole("tab", { name: "Daily Planner", selected: true }).waitFor();

  // Escape stays reserved for the app and never exits Edit mode.
  await page.keyboard.press("Escape");
  expect(await toolbar.isVisible()).toBe(true);

  // Enable Card Chat and run a scripted turn that builds a 2-screen app.
  await enableCardChat(page);
  expect(await showing(application, page)).toEqual({ frame: true, chat: true });
  const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;
  const buildTurns: Record<string, ChatStep[]> = {
    "build planner": [
      { call: "read_prototype" },
      { call: "read_ui_sdk_docs", input: { topic: "button" } },
      {
        call: "edit_prototype",
        input: {
          changes: [
            { action: "upsert", kind: "meta", defaultScreen: "home" },
            { action: "add", kind: "screen", name: "home", title: "Home", html: homeHtml },
            { action: "add", kind: "screen", name: "details", title: "Details", html: detailsHtml },
            { action: "add", kind: "script", name: "nav", js: appScript },
          ],
        },
      },
      { call: "inspect_prototype", input: { screen: "home", viewport: "desktop" } },
      { say: "Built the planner." },
    ],
  };
  await scriptChat(application, buildTurns);
  const builtTurn = await chatTurn(chat, "build planner");
  expect(await builtTurn.getAttribute("data-state")).toBe("done");
  await appPane
    .frameLocator("iframe.prototype-frame")
    .getByRole("heading", { name: "App Home" })
    .waitFor();

  const seen = await chatSeen(application);
  expect(seen.tools).toEqual([
    "read_prototype",
    "edit_prototype",
    "read_ui_sdk_docs",
    "inspect_prototype",
    "use_app",
  ]);
  expect(await showing(application, page)).toEqual({ frame: true, chat: true });

  // Verify per-mount channel nonce filtering in real Electron.
  await verifyChannelNonceFiltering(page);

  // Switch screens via Screen picker and verify Reload rotates channel nonce.
  const screenSelect = toolbar.getByRole("combobox", { name: "Screen", exact: true });
  await screenSelect.click();
  await page.getByRole("option", { name: "Details", exact: true }).click();
  await appPane
    .frameLocator("iframe.prototype-frame")
    .getByRole("heading", { name: "App Details" })
    .waitFor();

  const channelBeforeReload = await appPane
    .locator("iframe.prototype-frame")
    .evaluate(
      (el: HTMLIFrameElement) =>
        /<meta name="scope-channel" content="([^"]+)"/.exec(el.srcdoc)?.[1],
    );
  await toolbar.getByRole("button", { name: "Reload app", exact: true }).click();
  await expect
    .poll(() =>
      appPane
        .locator("iframe.prototype-frame")
        .evaluate(
          (el: HTMLIFrameElement) =>
            /<meta name="scope-channel" content="([^"]+)"/.exec(el.srcdoc)?.[1],
        ),
    )
    .not.toBe(channelBeforeReload);
  await appPane
    .frameLocator("iframe.prototype-frame")
    .getByRole("heading", { name: "App Details" })
    .waitFor();

  // Turn-level Undo in chat removes the built screens, and toolbar Undo restores them (undoes "Undo turn").
  await builtTurn.getByRole("button", { name: "Undo turn", exact: true }).click();
  await appPane.getByText("This app has no screens yet.").waitFor();
  await toolbar.getByRole("button", { name: "Undo Undo turn", exact: true }).click();
  await appPane
    .frameLocator("iframe.prototype-frame")
    .getByRole("heading", { name: "App Details" })
    .waitFor();

  // Switch Edit -> Use via toolbar switch (hides toolbar and chat), then Use -> Edit via Cmd+K.
  await toolbar.getByRole("radio", { name: "Use", exact: true }).click();
  await toolbar.waitFor({ state: "detached" });
  expect(await showing(application, page)).toEqual({ frame: true, chat: false });
  await appPane.getByRole("button", { name: "Edit app", exact: true }).waitFor();

  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("option", { name: "Edit app", exact: true }).click();
  await toolbar.waitFor();
  expect(await showing(application, page)).toEqual({ frame: true, chat: true });

  // Fullscreen supports View mode for app tabs, hiding Edit toolbar/chat and the Use-mode Edit button.
  await page.keyboard.press("ControlOrMeta+Shift+f");
  const fullscreenSelect = page.getByRole("combobox", { name: "Fullscreen app mode", exact: true });
  await fullscreenSelect.waitFor();
  await fullscreenSelect.click();
  await page.getByRole("option", { name: "View", exact: true }).click();
  await toolbar.waitFor({ state: "detached" });
  expect(await showing(application, page)).toEqual({ frame: true, chat: false });
  expect(await appPane.getByRole("button", { name: "Edit app", exact: true }).count()).toBe(0);
  await page.keyboard.press("Escape");
  await toolbar.waitFor();
  await page.keyboard.press("Escape");
  await fullscreenSelect.waitFor({ state: "detached" });

  // Closing an always-permanent app tab hides it to the drawer without trashing it.
  const chatDir = chatFolderPath(cardId, settingsDir);
  expect(existsSync(chatDir)).toBe(true);
  await page.keyboard.press("ControlOrMeta+w");
  await expect.poll(() => page.getByRole("tab", { name: "Daily Planner" }).count()).toBe(0);
  await page.locator(".tab-overflow-trigger").click();
  await page
    .locator(".tab-overflow-popup")
    .getByRole("button", { name: /Daily Planner/ })
    .click();
  await page.getByRole("tab", { name: "Daily Planner", selected: true }).waitFor();
  expect((await readAppTabState(page, appTabId)).cardId).toBe(cardId);

  // Move to Trashcan, verify TrashSummary counts 1 app and 0 canvases/cards, and Empty Trashcan cascades.
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("option", { name: "Move to Trashcan", exact: true }).click();
  await expect.poll(() => page.getByRole("tab", { name: "Daily Planner" }).count()).toBe(0);

  const summary = await page.evaluate(async () => {
    const retained = await window.scope.retainedTabs();
    const trashed = retained
      .filter((entry) => entry.trashedAt !== null)
      .map((entry) => ({ id: entry.tab.id, trashedAt: entry.trashedAt! }));
    return window.scope.trashSummary(trashed);
  });
  expect(summary).toEqual({
    tabs: 1,
    notes: 0,
    snoozes: 0,
    canvases: 0,
    cards: 0,
    apps: 1,
    vfsFiles: 0,
  });

  await page.locator(".tab-overflow-trigger").click();
  await page
    .locator(".tab-overflow-popup")
    .getByRole("button", { name: "Trashcan", exact: true })
    .click();
  await page.getByRole("button", { name: /Empty Trashcan…/ }).click();
  await page.getByText(/Includes 1 app\./).waitFor();

  await page.evaluate(async () => {
    const retained = await window.scope.retainedTabs();
    const trashed = retained
      .filter((entry) => entry.trashedAt !== null)
      .map((entry) => ({ id: entry.tab.id, trashedAt: entry.trashedAt! }));
    await window.scope.emptyTrash(trashed);
  });

  // SQLite cascade removes board, card, history, ids, and chat rows; chat temp folder is cleaned up.
  for (const table of [
    "canvas_boards",
    "canvas_cards",
    "canvas_history",
    "canvas_ids",
    "canvas_chat",
  ]) {
    const rows = queryDb<{ n: number }>(
      settingsDir,
      `SELECT count(*) AS n FROM ${table} WHERE tab_id = ?`,
      appTabId,
    );
    expect(rows[0]?.n, `${table} should have 0 rows for deleted app`).toBe(0);
  }
  await expect.poll(() => existsSync(chatDir)).toBe(false);
  await page.keyboard.press("Escape");
}

async function verifyPromoteFromCanvas(
  application: ElectronApplication,
  page: Page,
  settingsDir: string,
) {
  const canvasTabId = await newCanvas(page, "Sketches");
  const board = pane(page);

  // Add a prototype card and populate it + give it chat history.
  await board.getByRole("button", { name: "Add card" }).click();
  await board.getByRole("menuitem", { name: "UI prototype" }).click();
  const card = board.getByRole("group", { name: "UI prototype", exact: true });
  await card.waitFor();
  const sourceCardId = (await card.getAttribute("data-card-id"))!;

  await seedContent(page, canvasTabId, sourceCardId, "Seed prototype", [
    { op: "put", id: "$m", value: { type: "meta", defaultScreen: "home" } },
    {
      op: "put",
      id: "$h",
      value: {
        type: "screen",
        name: "home",
        title: "Home",
        order: "a",
        html: "<h1>Sketch Home</h1>",
      },
    },
  ]);

  await openCard(page, "UI prototype");
  expect(await showing(application, page)).toEqual({ frame: true, chat: true });
  const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;
  await scriptChat(application, {
    "sketch edit": [
      { call: "read_prototype" },
      {
        call: "edit_prototype",
        input: {
          changes: [
            {
              action: "patch",
              kind: "screen",
              name: "home",
              find: "Sketch Home",
              replace: "Sketch Home v2",
            },
          ],
        },
      },
      { say: "Noted on the canvas sketch." },
    ],
    "evolve app": [
      { call: "read_prototype" },
      {
        call: "edit_prototype",
        input: {
          changes: [
            {
              action: "patch",
              kind: "screen",
              name: "home",
              find: "Sketch Home v2",
              replace: "Standalone App Home",
            },
          ],
        },
      },
      { say: "Updated the standalone app." },
    ],
  });
  const sourceTurn = await chatTurn(chat, "sketch edit");
  await sourceTurn.getByRole("button", { name: "Undo turn", exact: true }).waitFor();

  // Promote is refused while the source chat has a running turn.
  execDb(
    settingsDir,
    "UPDATE canvas_chat SET running = 1 WHERE tab_id = ? AND card_id = ?",
    canvasTabId,
    sourceCardId,
  );
  const runningError = await page.evaluate(
    async ({ sourceTabId, sourceCardId }) => {
      try {
        await window.scope.promotePrototypeToApp({ sourceTabId, sourceCardId });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    { sourceTabId: canvasTabId, sourceCardId },
  );
  expect(runningError).toContain("Wait for the current turn to finish.");
  execDb(
    settingsDir,
    "UPDATE canvas_chat SET running = 0 WHERE tab_id = ? AND card_id = ?",
    canvasTabId,
    sourceCardId,
  );

  // Promote from the prototype card editor: opens in Use mode because it has a screen.
  const cardTools = pane(page).getByRole("toolbar", { name: "Card" });
  await cardTools.getByRole("button", { name: "Promote to App", exact: true }).click();
  await page.getByRole("tab", { name: "UI prototype", selected: true }).waitFor();
  const promotedTabId = (await page
    .getByRole("tab", { name: "UI prototype", selected: true })
    .getAttribute("id"))!.slice(4);
  const promotedState = await readAppTabState(page, promotedTabId);
  expect(promotedState.mode).toBe("use");
  expect(promotedState.cardId).not.toBe(sourceCardId);
  await pane(page)
    .frameLocator("iframe.prototype-frame")
    .getByRole("heading", { name: "Sketch Home v2" })
    .waitFor();

  // Verify copied chat row has preserved items, cleared turn changes, and reset harness_session/running/turn.
  const [copiedChat] = queryDb<{
    harness_session: string | null;
    running: number;
    turn: string | null;
    items: string;
  }>(
    settingsDir,
    "SELECT harness_session, running, turn, items FROM canvas_chat WHERE tab_id = ? AND card_id = ?",
    promotedTabId,
    promotedState.cardId,
  );
  expect(copiedChat).toBeTruthy();
  expect(copiedChat.harness_session).toBeNull();
  expect(copiedChat.running).toBe(0);
  expect(copiedChat.turn).toBeNull();
  expect(copiedChat.items).toContain("Noted on the canvas sketch.");
  const copiedItems = JSON.parse(copiedChat.items) as Array<{ kind: string; changes?: string[] }>;
  const copiedTurns = copiedItems.filter((item) => item.kind === "turn");
  expect(copiedTurns.length).toBeGreaterThan(0);
  for (const turn of copiedTurns) expect(turn.changes).toEqual([]);

  // Switch promoted app to Edit mode: visible chat history appears without "Undo turn" on the copied turn,
  // and new edits stay independent of the source card.
  await pane(page).getByRole("button", { name: "Edit app", exact: true }).click();
  expect(await showing(application, page)).toEqual({ frame: true, chat: true });
  await chat
    .locator(".chat-message-agent")
    .filter({ hasText: "Noted on the canvas sketch." })
    .waitFor();
  expect(await chat.getByRole("button", { name: "Undo turn", exact: true }).count()).toBe(0);
  await chatTurn(chat, "evolve app");
  await pane(page)
    .frameLocator("iframe.prototype-frame")
    .getByRole("heading", { name: "Standalone App Home" })
    .waitFor();

  // Source canvas card still has the untouched original content!
  const sourceContent = await cardContent(page, canvasTabId, sourceCardId);
  expect(JSON.stringify(sourceContent)).toContain("Sketch Home v2");
  expect(JSON.stringify(sourceContent)).not.toContain("Standalone App Home");

  // Defensively sanitize lingering pending approvals and running tool items on Promote.
  execDb(
    settingsDir,
    "UPDATE canvas_chat SET items = ? WHERE tab_id = ? AND card_id = ?",
    JSON.stringify([
      { kind: "tool", id: "tool-1", name: "edit_prototype", state: "running" },
      {
        kind: "approval",
        id: "approval-1",
        title: "Run command",
        detail: "echo hi",
        state: "pending",
      },
      { kind: "turn", id: "turn-1", state: "done", changes: ["Edited home"] },
    ]),
    canvasTabId,
    sourceCardId,
  );
  const sanitizedTab = await page.evaluate((input) => window.scope.promotePrototypeToApp(input), {
    sourceTabId: canvasTabId,
    sourceCardId,
  });
  const sanitizedCardId = (sanitizedTab.state.data as { cardId: string }).cardId;
  const [sanitizedRow] = queryDb<{ items: string }>(
    settingsDir,
    "SELECT items FROM canvas_chat WHERE tab_id = ? AND card_id = ?",
    sanitizedTab.id,
    sanitizedCardId,
  );
  expect(JSON.parse(sanitizedRow.items)).toEqual([
    { kind: "tool", id: "tool-1", name: "edit_prototype", state: "failed" },
    {
      kind: "approval",
      id: "approval-1",
      title: "Run command",
      detail: "echo hi",
      state: "denied",
    },
    { kind: "turn", id: "turn-1", state: "done", changes: [] },
  ]);

  // Promoting an empty prototype card from the Canvas board opens in Edit mode.
  await page.getByRole("tab", { name: "Sketches" }).click();
  await pane(page)
    .getByRole("toolbar", { name: "Card" })
    .getByRole("button", { name: "Board" })
    .click();
  await board.getByRole("button", { name: "Add card" }).click();
  await board.getByRole("menuitem", { name: "UI prototype" }).click();
  const emptyCard = board.getByRole("group", { name: "UI prototype", exact: true }).last();
  await emptyCard.click();
  await board.getByRole("button", { name: "Promote to App", exact: true }).click();
  await pane(page).getByRole("toolbar", { name: "App" }).waitFor();
  await pane(page).getByText("This app has no screens yet.").waitFor();
}

test(
  "standalone app tabs support New app, Edit/Use mode, scripted chat, Promote from Canvas, channel nonces, and Trashcan cascade",
  { timeout: 180_000 },
  async () => {
    const f = await desktopFixture({ hideInitialPrompts: true });
    const application = await f.launch();
    try {
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();

      await verifyAppLifecycleAndChat(application, page, f.settingsDirectory);
      await verifyPromoteFromCanvas(application, page, f.settingsDirectory);
    } finally {
      await application.close();
      await rm(f.directory, { recursive: true, force: true });
    }
  },
);
