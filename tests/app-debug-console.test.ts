import { expect, test } from "vite-plus/test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { ElectronApplication, Page } from "@playwright/test";
import { desktopFixture } from "./desktop-fixture.ts";
import { chatTurn, scriptChat, showing, type ChatStep } from "./canvas-prototype-fixture.ts";

const debugAppHtml = `
  <h1>Debug Console App</h1>
  <div id="status">idle</div>
  <ui-button><button id="write-files-btn" type="button">Write VFS files</button></ui-button>
  <ui-button><button id="update-note-btn" type="button">Update note</button></ui-button>
  <ui-button><button id="read-3x-btn" type="button">Read 3 times</button></ui-button>
  <ui-button><button id="try-restore-btn" type="button">Try frame restore</button></ui-button>
  <ui-button data-agent-confirm="Triggers an uncaught script error"><button id="throw-err-btn" type="button" data-agent-confirm="Triggers an uncaught script error">Trigger error</button></ui-button>
  <ui-switch id="auto-sync" aria-label="Auto sync"></ui-switch>
`;

const debugAppScript = `
  import { vfs } from "@scope/app";

  const status = (text) => {
    const el = document.getElementById("status");
    if (el) el.textContent = text;
  };

  document.getElementById("write-files-btn")?.addEventListener("click", async () => {
    try {
      await vfs.writeText("/notes/hello.md", "# Hello\\n\\nFrom app script.", { parents: true });
      await vfs.writeText("/unsafe/page.html", "<h1>Untrusted</h1><script>window.__ran = true;</script>", { parents: true });
      status("wrote-files");
    } catch (error) {
      status("write-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });

  document.getElementById("update-note-btn")?.addEventListener("click", async () => {
    try {
      await vfs.writeText("/notes/hello.md", "# Hello\\n\\nUpdated concurrently by app.");
      status("updated-note");
    } catch (error) {
      status("update-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });

  document.getElementById("read-3x-btn")?.addEventListener("click", async () => {
    try {
      for (let i = 0; i < 3; i++) {
        await vfs.readText("/notes/hello.md");
      }
      status("read-3x-ok");
    } catch (error) {
      status("read-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });

  document.getElementById("try-restore-btn")?.addEventListener("click", async () => {
    try {
      await vfs.apply([{ op: "restore", id: 1 }]);
      status("restore-unexpected");
    } catch (error) {
      status("restore-refused:" + (error instanceof Error ? error.message : String(error)));
    }
  });

  document.getElementById("throw-err-btn")?.addEventListener("click", () => {
    setTimeout(() => {
      throw new Error("Synthetic app frame crash");
    }, 0);
  });
`;

function queryDb<T>(settingsDir: string, sql: string, ...params: SQLInputValue[]): T[] {
  const db = new DatabaseSync(join(settingsDir, "artifacts/scope.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all(...params) as T[];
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

async function openNewApp(page: Page): Promise<string> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
  await page.getByRole("option", { name: "New app", exact: true }).click();
  await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();
  return (await page
    .getByRole("tab", { name: "Untitled app", selected: true })
    .getAttribute("id"))!.slice(4);
}

async function toggleVfsCapability(page: Page, tabId: string, expected: boolean) {
  const toolbar = page.locator(`#pane-${tabId}`).getByRole("toolbar", { name: "App" });
  await toolbar.getByRole("button", { name: "Capabilities", exact: true }).click();
  const popover = page.getByRole("dialog", { name: "Capabilities", exact: true });
  await popover.waitFor();
  const vfsSwitch = popover.getByRole("switch", { name: "App files", exact: true });
  await vfsSwitch.click();
  await expect.poll(() => vfsSwitch.getAttribute("aria-checked")).toBe(String(expected));
  await page.keyboard.press("Escape");
  await popover.waitFor({ state: "detached" });
}

test(
  "app Debug Console: live Activity ledger, VFS browser with edit/conflict/history/restore, UI snapshot & errors, and Cmd+K toggle in Use mode",
  { timeout: 120_000 },
  async () => {
    const fixture = await desktopFixture({ hideInitialPrompts: true });
    let application: ElectronApplication | null = null;
    try {
      application = await fixture.launch();
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      const tabId = await openNewApp(page);
      await enableCardChat(page);
      await expect
        .poll(() => showing(application!, page), { timeout: 10_000 })
        .toEqual({ frame: true, chat: true });

      const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;
      const buildTurns: Record<string, ChatStep[]> = {
        "build debug app": [
          {
            call: "edit_prototype",
            input: {
              changes: [
                {
                  action: "upsert",
                  kind: "meta",
                  defaultScreen: "home",
                  api: 1,
                  capabilities: ["vfs"],
                },
                { action: "add", kind: "screen", name: "home", title: "Home", html: debugAppHtml },
                { action: "add", kind: "script", name: "debug-app", js: debugAppScript },
              ],
            },
          },
          { say: "Built debug app." },
        ],
      };
      await scriptChat(application, buildTurns);
      const turn = await chatTurn(chat, "build debug app");
      expect(await turn.getAttribute("data-state")).toBe("done");

      const appPane = page.locator(`#pane-${tabId}`);
      const toolbar = appPane.getByRole("toolbar", { name: "App" });
      const frame = appPane.frameLocator("iframe.prototype-frame");
      await frame.getByRole("heading", { name: "Debug Console App" }).waitFor({ timeout: 15_000 });

      // 1. Open Console from Edit-mode toolbar; Files tab is hidden while vfs is off.
      await toolbar.getByRole("button", { name: "Console", exact: true }).click();
      const consoleEl = appPane.getByRole("region", { name: "Debug Console" });
      await consoleEl.waitFor({ state: "visible" });
      expect(await consoleEl.getByRole("tab", { name: "Files" }).count()).toBe(0);

      // 2. Denied capability call streams live into Activity tab and stands out as Denied.
      await frame.locator("#write-files-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toContain("write-err:");

      const activityLog = consoleEl.getByRole("log", { name: "Capability activity" });
      await activityLog.locator('.app-console-row[data-status="denied"]').first().waitFor({
        timeout: 10_000,
      });

      // 3. Grant vfs -> Files tab appears immediately; Activity shows person vfs.grant.
      await toggleVfsCapability(page, tabId, true);
      await consoleEl.getByRole("tab", { name: "Files" }).waitFor({ state: "visible" });
      await activityLog
        .locator('.app-console-row[data-actor="person"]')
        .filter({ hasText: "vfs.grant" })
        .first()
        .waitFor({ timeout: 10_000 });

      // 4. App writes VFS files and reads 3 times identically -> writes appear live,
      // routine reads stay hidden by default, and Show reads reveals collapsed ×3 badge!
      await frame.locator("#write-files-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("wrote-files");
      await frame.locator("#read-3x-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("read-3x-ok");

      // Expandable details + filters + Show reads collapse.
      await consoleEl.getByRole("button", { name: /Show reads/i }).click();
      await activityLog.getByText("×3").first().waitFor({ timeout: 10_000 });

      // Expand a write row to inspect sanitized args and duration.
      const writeTrigger = activityLog.getByRole("button", { name: /vfs\.write/ }).first();
      await writeTrigger.click();
      await activityLog.locator(".app-console-row-details").first().waitFor({ state: "visible" });

      // Filter by Denied / Errors -> only denied/error rows shown.
      await consoleEl.getByRole("radio", { name: "Denied / Errors" }).click();
      await expect
        .poll(async () => activityLog.locator('.app-console-row[data-status="ok"]').count())
        .toBe(0);
      expect(
        await activityLog.locator('.app-console-row[data-status="denied"]').count(),
      ).toBeGreaterThan(0);

      // 5. Switch to Files tab -> live tree shows app-written files; HTML previews as source text (no iframe).
      await consoleEl.getByRole("tab", { name: "Files" }).click();
      const filesTab = consoleEl.getByTestId("console-files-tab");
      await filesTab.waitFor({ state: "visible" });
      await filesTab.locator('[data-vfs-path="/unsafe/page.html"]').waitFor({ timeout: 10_000 });

      // Click HTML file -> previewed as plain/highlighted text, ZERO iframe inside console!
      await filesTab.locator('[data-vfs-path="/unsafe/page.html"]').click();
      await expect
        .poll(() => filesTab.locator(".app-console-vfs-preview").textContent(), { timeout: 10_000 })
        .toContain("window.__ran = true");
      expect(await consoleEl.locator("iframe").count()).toBe(0);

      // Select /notes/hello.md, enter Edit mode, have app update concurrently -> Save detects VersionConflict!
      await filesTab.locator('[data-vfs-path="/notes/hello.md"]').click();
      await filesTab
        .getByRole("button", { name: "Edit", exact: true })
        .waitFor({ timeout: 10_000 });
      await filesTab.getByRole("button", { name: "Edit", exact: true }).click();
      await frame.locator("#update-note-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("updated-note");
      await filesTab.getByRole("button", { name: "Save", exact: true }).click();
      await expect
        .poll(() => filesTab.getByRole("alert").textContent(), { timeout: 10_000 })
        .toContain("Version conflict");
      await filesTab.getByRole("button", { name: "Reload latest", exact: true }).click();

      // Create new file as person, edit + save, rename, inspect history, delete, and Restore!
      await filesTab.getByRole("button", { name: "New file", exact: true }).click();
      await filesTab.getByLabel("New file path").fill("/person-note.txt");
      await filesTab.getByRole("button", { name: "Create", exact: true }).click();
      await filesTab.getByLabel("Edit file contents").waitFor({ timeout: 10_000 });
      await filesTab.getByLabel("Edit file contents").fill("Written by person in console");
      await filesTab.getByRole("button", { name: "Save", exact: true }).click();
      await expect
        .poll(() => filesTab.locator(".app-console-vfs-preview").textContent(), { timeout: 10_000 })
        .toContain("Written by person in console");

      // Rename /person-note.txt -> /person-renamed.txt
      await filesTab.getByRole("button", { name: "Rename", exact: true }).click();
      await filesTab.getByLabel("Rename entry").fill("person-renamed.txt");
      await filesTab.getByRole("button", { name: "Save name", exact: true }).click();
      await filesTab.locator('[data-vfs-path="/person-renamed.txt"]').waitFor({ timeout: 10_000 });

      // Inspect revision history showing person attribution.
      await filesTab.getByRole("button", { name: "History", exact: true }).click();
      const historyAside = filesTab.getByLabel("File revision history");
      await historyAside.waitFor({ state: "visible" });
      await expect.poll(() => historyAside.textContent(), { timeout: 10_000 }).toContain("rename");
      expect(await historyAside.textContent()).toContain("You");

      // Delete -> appears in Recently deleted -> one-click Restore!
      await filesTab.getByRole("button", { name: "Delete /person-renamed.txt" }).click();
      const restoreBtn = filesTab.getByRole("button", { name: "Restore /person-renamed.txt" });
      await restoreBtn.waitFor({ timeout: 10_000 });
      await restoreBtn.click();
      await filesTab.locator('[data-vfs-path="/person-renamed.txt"]').waitFor({ timeout: 10_000 });

      // Verify person authorship in both app_vfs_revisions and app_capability_log!
      const personRestoreRevs = queryDb<{ author: string; action: string; path: string }>(
        fixture.settingsDirectory,
        "SELECT author, action, path FROM app_vfs_revisions WHERE tab_id = ? AND author = 'person' AND action = 'restore'",
        tabId,
      );
      expect(personRestoreRevs).toEqual([
        { author: "person", action: "restore", path: "/person-renamed.txt" },
      ]);
      const personRestoreLogs = queryDb<{ actor: string; method: string; status: string }>(
        fixture.settingsDirectory,
        "SELECT actor, method, status FROM app_capability_log WHERE tab_id = ? AND actor = 'person' AND capability = 'vfs' AND method = 'restore'",
        tabId,
      );
      expect(personRestoreLogs).toEqual([{ actor: "person", method: "restore", status: "ok" }]);

      // Security check: frame cannot invoke vfs.restore.
      await frame.locator("#try-restore-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toContain("restore-refused:");

      // 6. Switch to UI & Errors tab -> uncaught error appears live + Clear works + ui-sdk snapshot inspects components.
      await consoleEl.getByRole("tab", { name: "UI & Errors" }).click();
      const uiTab = consoleEl.getByTestId("console-ui-tab");
      await uiTab.waitFor({ state: "visible" });

      // Live ui-sdk snapshot shows active screen, components, actions, and Confirm marker.
      await uiTab.getByRole("button", { name: "Refresh snapshot", exact: true }).click();
      const compList = uiTab.getByRole("list", { name: "ui-sdk components" });
      await compList.waitFor({ timeout: 10_000 });
      await expect
        .poll(() => compList.textContent(), { timeout: 10_000 })
        .toContain("Confirm: Triggers an uncaught script error");
      expect(await compList.textContent()).toContain("Auto sync");

      // Trigger uncaught error in app frame -> appears in UI & Errors tab, then Clear removes it.
      await frame.locator("#throw-err-btn").click();
      await expect
        .poll(() => uiTab.getByRole("log", { name: "Uncaught errors" }).textContent(), {
          timeout: 10_000,
        })
        .toContain("Synthetic app frame crash");
      await uiTab.getByRole("button", { name: "Clear", exact: true }).click();
      await expect
        .poll(() => uiTab.textContent(), { timeout: 10_000 })
        .toContain("No uncaught script errors or unhandled rejections.");

      // 7. Switch to Use mode -> toggle Console via Cmd+K Current Tab actions ("Close Console" / "Open Console").
      await toolbar.getByRole("radio", { name: "Use", exact: true }).click();
      await consoleEl.waitFor({ state: "visible" });

      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("option", { name: "Close Console", exact: true }).click();
      await consoleEl.waitFor({ state: "detached" });

      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("option", { name: "Open Console", exact: true }).click();
      await consoleEl.waitFor({ state: "visible" });

      await application.close();
      application = null;
    } finally {
      if (application) await application.close().catch(() => {});
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  },
);
