import { expect, test } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ElectronApplication, Page } from "@playwright/test";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { pane } from "./canvas-fixture.ts";
import { chatTurn, scriptChat, showing, type ChatStep } from "./canvas-prototype-fixture.ts";

const homeHtml = `
  <h1>Capabilities Demo</h1>
  <div id="preview-flag"></div>
  <div id="status">idle</div>
  <a id="plain-link" href="https://example.com/plain">Plain link</a>
  <a id="blank-link" href="https://example.com/blank" target="_blank">Blank link</a>
  <button id="popup-btn" type="button">Popup link</button>
  <button id="api-link-btn" type="button">API link</button>
  <button id="bypass-https-btn" type="button">Bypass HTTPS</button>
  <button id="bypass-scope-btn" type="button">Bypass Scope</button>
  <button id="open-win-btn" type="button">Open inspector</button>
  <button id="open-bad-screen-btn" type="button">Open missing screen</button>
  <button id="open-raw-html-btn" type="button">Open raw HTML</button>
  <button id="open-many-btn" type="button">Open 9 windows</button>
  <button id="broadcast-btn" type="button">Broadcast</button>
  <a id="hash-link" href="#section-2">Jump to section 2</a>
  <div style="height: 1200px"></div>
  <h2 id="section-2">Section Two</h2>
`;

const inspectorHtml = `
  <h1>Inspector Window</h1>
  <div id="win-ctx"></div>
  <div id="win-msg">none</div>
`;

const demoScript = `
  import { openExternal, windows, isPreview } from "@scope/app";
  const status = (text) => {
    const el = document.getElementById("status");
    if (el) el.textContent = text;
  };
  const previewEl = document.getElementById("preview-flag");
  if (previewEl) previewEl.textContent = isPreview ? "preview" : "live";

  if (windows.window.openerId !== null) {
    const ctxEl = document.getElementById("win-ctx");
    if (ctxEl) ctxEl.textContent = JSON.stringify(windows.window.context);
    windows.watch((msg) => {
      const msgEl = document.getElementById("win-msg");
      if (msgEl) msgEl.textContent = JSON.stringify(msg);
    });
  } else if (isPreview) {
    void openExternal("https://example.com/preview-only");
    void windows.open({ screen: "inspector", title: "Preview Win" });
  }

  document.getElementById("popup-btn")?.addEventListener("click", () => {
    window.open("https://example.com/popup", "_blank");
  });
  document.getElementById("api-link-btn")?.addEventListener("click", async () => {
    try {
      const res = await openExternal("https://example.com/api");
      status("api-ok:" + res.url);
    } catch (error) {
      status("api-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
  document.getElementById("bypass-https-btn")?.addEventListener("click", () => {
    location.href = "https://example.com/bypass";
  });
  document.getElementById("bypass-scope-btn")?.addEventListener("click", () => {
    location.href = "scope://app/index.html";
  });
  document.getElementById("open-win-btn")?.addEventListener("click", async () => {
    try {
      const res = await windows.open({
        screen: "inspector",
        title: "Item Inspector",
        context: { itemId: 42 },
      });
      status("win-ok:" + res.id);
    } catch (error) {
      status("win-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
  document.getElementById("open-bad-screen-btn")?.addEventListener("click", async () => {
    try {
      await windows.open({ screen: "no-such-screen" });
      status("bad-screen-unexpected");
    } catch (error) {
      status("bad-screen-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
  document.getElementById("open-raw-html-btn")?.addEventListener("click", async () => {
    try {
      await windows.open({ screen: "inspector", html: "<p>raw</p>" });
      status("raw-html-unexpected");
    } catch (error) {
      status("raw-html-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
  document.getElementById("open-many-btn")?.addEventListener("click", async () => {
    let opened = 0;
    let ninthError = "";
    for (let i = 0; i < 9; i++) {
      try {
        await windows.open({ screen: "inspector", title: "Win " + (i + 1) });
        opened++;
      } catch (error) {
        ninthError = error instanceof Error ? error.message : String(error);
      }
    }
    status("many:" + opened + ":" + ninthError);
  });
  document.getElementById("broadcast-btn")?.addEventListener("click", async () => {
    await windows.broadcast({ ping: "hello" });
    status("broadcast-ok");
  });
`;

function queryDb<T>(settingsDir: string, sql: string, ...params: unknown[]): T[] {
  const db = new DatabaseSync(join(settingsDir, "artifacts/scope.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

async function stubShellOpenExternal(application: ElectronApplication) {
  await application.evaluate(({ shell }) => {
    const urls: string[] = [];
    (globalThis as Record<string, unknown>).__scopeOpenedUrls = urls;
    shell.openExternal = async (url: string) => {
      urls.push(url);
    };
  });
}

async function readOpenedUrls(application: ElectronApplication): Promise<string[]> {
  return application.evaluate(() => [
    ...(((globalThis as Record<string, unknown>).__scopeOpenedUrls as string[]) ?? []),
  ]);
}

async function clearOpenedUrls(application: ElectronApplication): Promise<void> {
  await application.evaluate(() => {
    const urls = (globalThis as Record<string, unknown>).__scopeOpenedUrls as string[] | undefined;
    if (urls) urls.length = 0;
  });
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

async function openNewApp(page: Page): Promise<string> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
  await page.getByRole("option", { name: "New app", exact: true }).click();
  await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();
  return (await page
    .getByRole("tab", { name: "Untitled app", selected: true })
    .getAttribute("id"))!.slice(4);
}

async function seedDemoAppViaChat(application: ElectronApplication, page: Page) {
  await enableCardChat(page);
  expect(await showing(application, page)).toEqual({ frame: true, chat: true });
  const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;
  const turns: Record<string, ChatStep[]> = {
    "build demo": [
      {
        call: "edit_prototype",
        input: {
          changes: [
            {
              action: "upsert",
              kind: "meta",
              defaultScreen: "home",
              api: 1,
              capabilities: ["external-links", "windows"],
            },
            { action: "add", kind: "screen", name: "home", title: "Home", html: homeHtml },
            {
              action: "add",
              kind: "screen",
              name: "inspector",
              title: "Inspector",
              html: inspectorHtml,
            },
            { action: "add", kind: "script", name: "demo", js: demoScript },
          ],
        },
      },
      { call: "inspect_prototype", input: { screen: "home", viewport: "desktop" } },
      { say: "Built the demo." },
    ],
  };
  await scriptChat(application, turns);
  const turn = await chatTurn(chat, "build demo");
  expect(await turn.getAttribute("data-state")).toBe("done");
  await pane(page)
    .frameLocator("iframe.prototype-frame")
    .getByRole("heading", { name: "Capabilities Demo" })
    .waitFor();
}

async function verifyExternalLinksAndOptionA(
  application: ElectronApplication,
  page: Page,
  tabId: string,
  settingsDir: string,
) {
  const appPane = pane(page);
  const frame = appPane.frameLocator("iframe.prototype-frame");

  // Offscreen inspect_prototype ran in preview mode without touching shell.openExternal or the ledger.
  expect(await frame.locator("#preview-flag").textContent()).toBe("live");
  expect(await readOpenedUrls(application)).toEqual([]);
  const initialLogs = queryDb<{ id: number }>(
    settingsDir,
    "SELECT id FROM app_capability_log WHERE tab_id = ?",
    tabId,
  );
  expect(initialLogs).toEqual([]);

  // Plain link, target="_blank", and window.open all route through external-links and show toast.
  await frame.locator("#plain-link").click();
  await expect
    .poll(() => readOpenedUrls(application), { timeout: 10_000 })
    .toContain("https://example.com/plain");
  await appPane.getByText("Opened https://example.com/plain").waitFor();

  await frame.locator("#blank-link").click();
  await expect
    .poll(() => readOpenedUrls(application), { timeout: 10_000 })
    .toContain("https://example.com/blank");

  await frame.locator("#popup-btn").click();
  await expect
    .poll(() => readOpenedUrls(application), { timeout: 10_000 })
    .toContain("https://example.com/popup");

  // #hash link scrolls locally without destroying the sandboxed iframe.
  await clearOpenedUrls(application);
  await frame.locator("#hash-link").click();
  await expect.poll(() => frame.locator("#section-2").isVisible()).toBe(true);
  expect(await frame.getByRole("heading", { name: "Capabilities Demo" }).count()).toBe(1);
  expect(await readOpenedUrls(application)).toEqual([]);

  // Unintercepted script navigations (HTTPS and scope://) are blocked by main's backstop.
  await frame.locator("#bypass-https-btn").click();
  await frame.locator("#bypass-scope-btn").click();
  await expect
    .poll(
      () =>
        queryDb<{ method: string; status: string }>(
          settingsDir,
          "SELECT method, status FROM app_capability_log WHERE tab_id = ? AND method = 'navigate'",
          tabId,
        ).length,
      { timeout: 10_000 },
    )
    .toBeGreaterThanOrEqual(2);
  expect(await frame.getByRole("heading", { name: "Capabilities Demo" }).count()).toBe(1);
  expect(await readOpenedUrls(application)).toEqual([]);

  // Turn off External links via Capabilities popover -> calls denied and logged.
  const toolbar = appPane.getByRole("toolbar", { name: "App" });
  await toolbar.getByRole("button", { name: "Capabilities", exact: true }).click();
  const popover = page.getByRole("dialog", { name: "Capabilities", exact: true });
  await popover.waitFor();
  expect(await popover.getByText("Requested by app").count()).toBe(2);
  const linksSwitch = popover.getByRole("switch", { name: "External links", exact: true });
  await linksSwitch.click();
  await expect.poll(() => linksSwitch.getAttribute("aria-checked")).toBe("false");
  await page.keyboard.press("Escape");

  await frame.locator("#api-link-btn").click();
  await expect
    .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
    .toContain('api-err:Capability "external-links" is turned off');
  expect(await readOpenedUrls(application)).toEqual([]);
  const deniedRows = queryDb<{ status: string; method: string }>(
    settingsDir,
    "SELECT status, method FROM app_capability_log WHERE tab_id = ? AND capability = 'external-links' AND method = 'open' AND status = 'denied'",
    tabId,
  );
  expect(deniedRows.length).toBeGreaterThanOrEqual(1);

  // Re-enable External links via Search (Cmd+K) -> App capabilities and test Option A agent-turn prompt.
  await page.getByRole("button", { name: "Search and controls" }).click();
  await page.getByLabel("Search artifacts", { exact: true }).fill("App capabilities");
  await page.getByRole("option", { name: "App capabilities", exact: true }).click();
  await popover.waitFor();
  await linksSwitch.click();
  await expect.poll(() => linksSwitch.getAttribute("aria-checked")).toBe("true");
  await page.keyboard.press("Escape");

  await page.evaluate(
    (id) =>
      window.scope.setAppAgentTurn({
        tabId: id,
        active: true,
        causeId: "turn-cause-42",
        actor: "agent:claude",
      }),
    tabId,
  );

  // Option A Deny path.
  await frame.locator("#api-link-btn").click();
  const confirmDialog = page.getByRole("alertdialog", { name: "Open external link?" });
  await confirmDialog.waitFor();
  await confirmDialog.getByText("https://example.com/api").waitFor();
  expect(await readOpenedUrls(application)).toEqual([]);
  await confirmDialog.getByRole("button", { name: "Deny", exact: true }).click();
  await expect
    .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
    .toContain("denied");
  expect(await readOpenedUrls(application)).toEqual([]);

  // Option A Allow path.
  await frame.locator("#api-link-btn").click();
  await confirmDialog.waitFor();
  await confirmDialog.getByRole("button", { name: "Allow", exact: true }).click();
  await expect
    .poll(() => readOpenedUrls(application), { timeout: 10_000 })
    .toContain("https://example.com/api");
  await expect
    .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
    .toBe("api-ok:https://example.com/api");
  const causeRows = queryDb<{ status: string; cause_id: string | null }>(
    settingsDir,
    "SELECT status, cause_id FROM app_capability_log WHERE tab_id = ? AND cause_id = 'turn-cause-42' ORDER BY id ASC",
    tabId,
  );
  expect(causeRows.map((row) => row.status)).toEqual(["denied", "ok"]);

  await page.evaluate((id) => window.scope.setAppAgentTurn({ tabId: id, active: false }), tabId);
}

async function verifyFloatingWindowsAndCascade(page: Page, tabId: string, settingsDir: string) {
  const appPane = pane(page);
  const mainFrame = appPane.frameLocator("iframe.prototype-frame");

  // Unknown screen and raw HTML are cleanly refused.
  await mainFrame.locator("#open-bad-screen-btn").click();
  await expect
    .poll(() => mainFrame.locator("#status").textContent())
    .toContain("bad-screen-err:There is no saved screen named");

  await mainFrame.locator("#open-raw-html-btn").click();
  await expect
    .poll(() => mainFrame.locator("#status").textContent())
    .toContain("raw-html-err:App windows open saved screens by name and do not accept raw HTML.");

  // Open floating window with saved screen and JSON context inside a sandboxed iframe.
  await mainFrame.locator("#open-win-btn").click();
  const winDialog = appPane.getByRole("dialog", { name: "Item Inspector" });
  await winDialog.waitFor();
  const winIframe = winDialog.locator("iframe");
  expect(await winIframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(await winIframe.getAttribute("csp")).toContain("default-src 'none'");

  const mainChannel = await appPane
    .locator("iframe.prototype-frame")
    .evaluate((el: HTMLIFrameElement) => /scope-channel" content="([^"]+)"/.exec(el.srcdoc)?.[1]);
  const winChannel = await winIframe.evaluate(
    (el: HTMLIFrameElement) => /scope-channel" content="([^"]+)"/.exec(el.srcdoc)?.[1],
  );
  expect(winChannel).toBeTruthy();
  expect(winChannel).not.toBe(mainChannel);

  const winFrame = winDialog.frameLocator("iframe");
  await expect
    .poll(() => winFrame.locator("#win-ctx").textContent(), { timeout: 10_000 })
    .toBe('{"itemId":42}');

  // Tab-scoped broadcast delivers messages to floating windows.
  await mainFrame.locator("#broadcast-btn").click();
  await expect
    .poll(() => winFrame.locator("#win-msg").textContent(), { timeout: 10_000 })
    .toBe('{"senderId":"main","value":{"ping":"hello"}}');

  // Close first window, then verify cap of 8 open windows.
  await winDialog.getByRole("button", { name: "Close app window", exact: true }).click();
  await winDialog.waitFor({ state: "detached" });

  await mainFrame.locator("#open-many-btn").click();
  await expect
    .poll(() => mainFrame.locator("#status").textContent(), { timeout: 10_000 })
    .toContain("many:8:Close a window before opening another");
  expect(await appPane.locator(".scope-content-window").count()).toBe(8);

  // Turning off Floating windows closes all open windows and denies new calls.
  const toolbar = appPane.getByRole("toolbar", { name: "App" });
  await toolbar.getByRole("button", { name: "Capabilities", exact: true }).click();
  const popover = page.getByRole("dialog", { name: "Capabilities", exact: true });
  await popover.waitFor();
  const windowsSwitch = popover.getByRole("switch", { name: "Floating windows", exact: true });
  await windowsSwitch.click();
  await expect.poll(() => windowsSwitch.getAttribute("aria-checked")).toBe("false");
  await page.keyboard.press("Escape");

  await expect.poll(() => appPane.locator(".scope-content-window").count()).toBe(0);

  await mainFrame.locator("#open-win-btn").click();
  await expect
    .poll(() => mainFrame.locator("#status").textContent())
    .toContain('win-err:Capability "windows" is turned off');
  const winDenied = queryDb<{ status: string }>(
    settingsDir,
    "SELECT status FROM app_capability_log WHERE tab_id = ? AND capability = 'windows' AND method = 'open' AND status = 'denied'",
    tabId,
  );
  expect(winDenied.length).toBeGreaterThanOrEqual(1);

  // Move app tab to Trashcan and Empty Trashcan -> ON DELETE CASCADE clears both tables.
  await page.getByRole("button", { name: "Search and controls" }).click();
  await page.getByRole("option", { name: "Move to Trashcan", exact: true }).click();
  await expect.poll(() => page.getByRole("tab", { name: "Untitled app" }).count()).toBe(0);

  expect(
    queryDb<{ n: number }>(
      settingsDir,
      "SELECT count(*) AS n FROM app_capabilities WHERE tab_id = ?",
      tabId,
    )[0]!.n,
  ).toBeGreaterThan(0);
  expect(
    queryDb<{ n: number }>(
      settingsDir,
      "SELECT count(*) AS n FROM app_capability_log WHERE tab_id = ?",
      tabId,
    )[0]!.n,
  ).toBeGreaterThan(0);

  await page.evaluate(async () => {
    const retained = await window.scope.retainedTabs();
    const trashed = retained
      .filter((entry) => entry.trashedAt !== null)
      .map((entry) => ({ id: entry.tab.id, trashedAt: entry.trashedAt! }));
    await window.scope.emptyTrash(trashed);
  });

  expect(
    queryDb<{ n: number }>(
      settingsDir,
      "SELECT count(*) AS n FROM app_capabilities WHERE tab_id = ?",
      tabId,
    )[0]!.n,
  ).toBe(0);
  expect(
    queryDb<{ n: number }>(
      settingsDir,
      "SELECT count(*) AS n FROM app_capability_log WHERE tab_id = ?",
      tabId,
    )[0]!.n,
  ).toBe(0);
}

test("app_capability_log ring buffer trims to 1,000 entries and sanitizes sensitive args", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-cap-store-"));
  const store = await ArtifactStore.open(dir);
  try {
    const tab = await store.createAppTab({
      groupId: "00000000-0000-4000-8000-000000000001",
      title: "Ring Buffer Test",
    });
    for (let i = 0; i < 1005; i++) {
      await store.appCapabilities.recordLog({
        tabId: tab.id,
        actor: "app",
        capability: "external-links",
        method: "open",
        args: { index: i, apiKey: "secret-key-value", token: "secret-token" },
        durationMs: 2,
        status: "ok",
      });
    }
    const entries = await store.appCapabilities.readLog(tab.id, 1000);
    expect(entries.length).toBe(1000);
    expect((entries[0]!.args as { index: number; apiKey: string; token: string }).index).toBe(1004);
    expect((entries[0]!.args as { apiKey: string }).apiKey).toBe("[redacted]");
    expect((entries[0]!.args as { token: string }).token).toBe("[redacted]");
    expect((entries.at(-1)!.args as { index: number }).index).toBe(5);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "app capabilities: grants, activity ledger, links/#hash/Option A, floating windows, preview isolation, and Trashcan cascade",
  { timeout: 120_000 },
  async () => {
    const f = await desktopFixture({ hideInitialPrompts: true });
    const application = await f.launch();
    try {
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      await stubShellOpenExternal(application);
      const tabId = await openNewApp(page);
      await seedDemoAppViaChat(application, page);
      await verifyExternalLinksAndOptionA(application, page, tabId, f.settingsDirectory);
      await verifyFloatingWindowsAndCascade(page, tabId, f.settingsDirectory);
    } finally {
      await application.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  },
);
