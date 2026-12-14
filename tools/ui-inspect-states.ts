import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron, type ElectronApplication, type Page } from "@playwright/test";
import { decodeLocalConnection } from "@irudd-scope/protocol";
import { ScopeClient } from "@irudd-scope/protocol/client";
import { testDisplay } from "./test-display.ts";

const require = createRequire(new URL("../apps/desktop/package.json", import.meta.url));

export type StateContext = {
  readonly page: Page;
  readonly app: ElectronApplication;
};

export type StateStep = (context: StateContext) => Promise<void>;

export interface IsolatedScopeSession {
  readonly app: ElectronApplication;
  readonly page: Page;
  readonly client: ScopeClient;
  readonly folderDir: string;
  close(succeeded: boolean): Promise<void>;
}

async function waitForConnection(connectionFile: string, timeoutMs = 20_000): Promise<ScopeClient> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(connectionFile, "utf8");
      const { endpoint, token } = decodeLocalConnection(JSON.parse(text));
      return new ScopeClient(endpoint, token);
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`Timed out waiting for Scope connection file at ${connectionFile}.`);
}

export function seedSyntheticHome(home: string) {
  const write = (rel: string, content: string) => {
    const target = join(home, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  };
  write(".claude/CLAUDE.md", "# Synthetic instructions\n\nUsed only by ui:inspect.\n");
  write(
    ".claude/skills/example-skill/SKILL.md",
    "---\nname: example-skill\ndescription: Synthetic skill for ui:inspect.\n---\n\n# Example\n",
  );
  write(".codex/AGENTS.md", "# Synthetic Codex instructions\n");
  write(".t3/userdata/usage-model-rates.json", JSON.stringify({ document: {} }));
  const dbPath = join(home, ".t3", "userdata", "statev2.sqlite");
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      create table projection_projects (project_id text primary key, title text);
      create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text, created_at text, updated_at text, deleted_at text);
      create table orchestration_v2_projection_subagents (thread_id text, child_thread_id text, origin text, updated_at text);
      create table orchestration_v2_projection_runs (run_id text primary key, thread_id text, ordinal integer, provider text, status text, requested_at text, completed_at text, payload_json text);
      create table orchestration_v2_projection_run_attempts (attempt_id text primary key, run_id text);
      create table orchestration_v2_projection_provider_turns (provider_turn_id text primary key, run_attempt_id text, started_at text, completed_at text, payload_json text);
      create table orchestration_v2_projection_turn_items (thread_id text, provider_turn_id text, run_id text, ordinal integer, type text, status text, payload_json text, updated_at text);
      create table orchestration_v2_projection_messages (thread_id text, role text, payload_json text, streaming integer, created_at text);
      create table orchestration_v2_projection_provider_threads (thread_id text, payload_json text, updated_at text);
    `);
    const recent = new Date(Date.now() - 10 * 60_000).toISOString();
    const ended = new Date(Date.now() - 8 * 60_000).toISOString();
    db.prepare("insert into projection_projects values (?, ?)").run("proj-1", "synthetic-app");
    db.prepare("insert into orchestration_v2_projection_threads values (?, ?, ?, ?, ?, null)").run(
      "thread-1",
      "proj-1",
      "Verify workshop bench layout",
      recent,
      ended,
    );
    db.prepare(
      "insert into orchestration_v2_projection_runs values (?, ?, 1, 'claudeAgent', 'completed', ?, ?, ?)",
    ).run("run-1", "thread-1", recent, ended, JSON.stringify({ model: "claude-opus-5-5" }));
    db.prepare("insert into orchestration_v2_projection_run_attempts values (?, ?)").run(
      "att-1",
      "run-1",
    );
    db.prepare("insert into orchestration_v2_projection_provider_turns values (?, ?, ?, ?, ?)").run(
      "turn-1",
      "att-1",
      recent,
      ended,
      JSON.stringify({
        usage: { input_tokens: 1200, cache_read_input_tokens: 8000, output_tokens: 600 },
      }),
    );
    db.prepare(
      "insert into orchestration_v2_projection_turn_items values (?, ?, ?, 1, 'command_execution', 'failed', ?, ?)",
    ).run(
      "thread-1",
      "turn-1",
      "run-1",
      JSON.stringify({
        title: "vp run check",
        detail: "exit 1",
        exitCode: 1,
        durationMs: 1420,
        output: "synthetic failure output",
      }),
      ended,
    );
  } finally {
    db.close();
  }
}

export function seedSyntheticFolder(folderDir: string) {
  const write = (rel: string, content: string) => {
    const target = join(folderDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  };
  write("README.md", "# Synthetic project\n\nUsed by Scope UI inspection.\n");
  write("src/index.ts", "export function greet(name: string) {\n  return `Hello, ${name}`;\n}\n");
  write("src/style.css", "body {\n  margin: 0;\n  font-family: sans-serif;\n}\n");
  write("docs/notes.md", "# Notes\n\n- Check folder tree hover\n- Check markdown preview\n");
}

export async function seedSyntheticArtifacts(client: ScopeClient, folderDir: string) {
  await client.publish(
    "ui-inspect-report",
    {
      title: "Workshop review report",
      name: "report",
      kind: "markdown",
      mediaType: "text/markdown",
      fileName: "report.md",
      expectedRevision: 0,
    },
    new TextEncoder().encode(
      "# Workshop review report\n\nSynthetic markdown document used by `ui:inspect`.\n\n## Summary\n\n- Brushed aluminium strip\n- Putty enamel cabinet\n- Green cutting mat\n",
    ),
  );
  await client.publish(
    "ui-inspect-html",
    {
      title: "Synthetic interactive card",
      name: "demo",
      kind: "html",
      mediaType: "text/html",
      fileName: "demo.html",
      expectedRevision: 0,
    },
    new TextEncoder().encode("<h1>Synthetic HTML</h1><p>Isolated preview.</p>"),
  );
  await client.folderSelect({
    path: folderDir,
    file: "docs/notes.md",
    title: "App",
  });
}

export async function closeOverlays(page: Page) {
  for (let i = 0; i < 4; i++) {
    const visible = await page
      .locator("[role='dialog'], .tab-overflow-popup, .fm-popover, .fm-menu, .prompt-menu")
      .first()
      .isVisible()
      .catch(() => false);
    if (!visible) break;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(160);
  }
}

export async function clickSearchAction(page: Page, name: string) {
  const dialog = page.getByRole("dialog", { name: "Search and controls" });
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const item = dialog
    .locator('[role="option"], button')
    .filter({ hasText: new RegExp(`^${escaped}$`) })
    .first();
  await item.click();
}

/** Opens a page of a new Notebook card, with a heading, a list, text and a picture on it. */
async function openNotebookPage(page: Page) {
  const pane = page.locator('[role="tabpanel"]:not([hidden])');
  if (
    await pane
      .locator(".nb-page-shell")
      .isVisible()
      .catch(() => false)
  )
    return;
  // A canvas of its own, so the card to open is the only one on its board.
  await page.getByRole("button", { name: "Search and controls" }).click();
  await clickSearchAction(page, "New canvas");
  await pane.locator(".canvas-surface").waitFor({ state: "visible", timeout: 10_000 });
  await pane.getByRole("button", { name: "Add card" }).click();
  await page.getByRole("menuitem", { name: "Notebook", exact: true }).click();
  await pane.locator(".canvas-card-body").first().dblclick();
  await pane.getByRole("button", { name: /create first page/i }).click();
  const title = pane.getByLabel("Page title", { exact: true });
  await title.fill("Field notes");
  await title.press("Enter");
  await page.keyboard.type("# Findings");
  await page.keyboard.press("Enter");
  await page.keyboard.type("1. Brushed aluminium strip");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Putty enamel cabinet");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await pane.locator(".nb-editor-content").evaluate(async (editor) => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 160;
    canvas.getContext("2d")!.fillRect(0, 0, 320, 160);
    const blob: Blob = await new Promise((done) =>
      canvas.toBlob((made) => done(made!), "image/png"),
    );
    const data = new DataTransfer();
    data.items.add(new File([blob], "picture.png", { type: "image/png" }));
    editor.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
    );
  });
  await pane.locator(".nb-editor-content figure img").waitFor({ timeout: 10_000 });
  await page.keyboard.type("Synthetic text under the picture.");
}

export function scopeStates(): Record<string, StateStep> {
  return {
    "workspace-document": async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("tab", { name: /Workshop review report/ }).click();
      await page.getByRole("heading", { name: "Workshop review report" }).waitFor();
    },
    drawer: async ({ page }) => {
      await closeOverlays(page);
      await page.locator(".tab-overflow-trigger").click();
      await page.locator(".tab-overflow-popup").waitFor({ state: "visible" });
    },
    trashcan: async ({ page }) => {
      await closeOverlays(page);
      const closeBtn = page.getByRole("button", { name: "Close Synthetic interactive card" });
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
        await page.waitForTimeout(150);
      }
      await page.locator(".tab-overflow-trigger").click();
      await page.locator(".tab-overflow-popup").waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Trashcan", exact: true }).click();
      const emptyBtn = page.getByRole("button", { name: /Empty Trashcan/ });
      if (await emptyBtn.isEnabled().catch(() => false)) {
        await emptyBtn.click();
        await page.waitForTimeout(150);
      }
    },
    search: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await page.getByRole("dialog", { name: "Search and controls" }).waitFor({ state: "visible" });
    },
    "search-filtered": async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      const dialog = page.getByRole("dialog", { name: "Search and controls" });
      await dialog.waitFor({ state: "visible" });
      const input = dialog.locator("input").first();
      await input.fill("Workshop");
      await dialog.locator(".artifact-list > *").first().waitFor({ state: "visible" });
    },
    settings: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await clickSearchAction(page, "Settings");
      await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor({
        state: "visible",
      });
    },
    prompts: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await clickSearchAction(page, "Prompts");
      await page.locator(".prompts-view").waitFor({ state: "visible" });
    },
    harnesses: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await clickSearchAction(page, "Harnesses");
      await page.locator(".harnesses-matrix").waitFor({ state: "visible", timeout: 10_000 });
    },
    sessions: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await clickSearchAction(page, "Agent sessions");
      await page.locator(".sessions-threads").waitFor({ state: "visible", timeout: 10_000 });
    },
    canvas: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await clickSearchAction(page, "New canvas");
      await page.locator(".canvas-surface").waitFor({ state: "visible", timeout: 10_000 });
    },
    boxes: async ({ page }) => {
      await closeOverlays(page);
      if (
        !(await page
          .locator(".canvas-surface")
          .isVisible()
          .catch(() => false))
      ) {
        await page.getByRole("button", { name: "Search and controls" }).click();
        await clickSearchAction(page, "New canvas");
        await page.locator(".canvas-surface").waitFor({ state: "visible", timeout: 10_000 });
      }
      if (
        !(await page
          .locator(".canvas-card")
          .first()
          .isVisible()
          .catch(() => false))
      ) {
        await page.getByRole("button", { name: "Add card" }).click();
        const boxesItem = page
          .locator('[role="menuitem"], .canvas-add-menu button')
          .filter({ hasText: /Boxes|Diagram/i })
          .first();
        await boxesItem.click();
        await page.locator(".canvas-card").first().waitFor({ state: "visible", timeout: 10_000 });
      }
      const card = page.locator(".canvas-card").first();
      const box = await card.boundingBox();
      if (box) {
        await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
        await page.locator(".boxes-editor").waitFor({ state: "visible", timeout: 10_000 });
        const zoomIn = page.locator(".canvas-card-area button[aria-label='Zoom in']").first();
        if (await zoomIn.isEnabled().catch(() => false)) {
          await zoomIn.click();
          await page.waitForTimeout(120);
        }
      }
    },
    "notebook-page": async ({ page }) => {
      await closeOverlays(page);
      await openNotebookPage(page);
    },
    "notebook-tree": async ({ page }) => {
      await closeOverlays(page);
      await openNotebookPage(page);
      const pane = page.locator('[role="tabpanel"]:not([hidden])');
      await pane.getByRole("button", { name: "Tree", exact: true }).click();
      await pane.locator("[data-page-id]").first().waitFor({ state: "visible", timeout: 10_000 });
    },
    folder: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("tab", { name: "App", exact: true }).click();
      await page.locator(".folder-tree").waitFor({ state: "visible", timeout: 10_000 });
    },
    app: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await clickSearchAction(page, "New app");
      await page.locator(".app-toolbar").waitFor({ state: "visible", timeout: 10_000 });
    },
  };
}

export async function launchIsolatedScope(
  appRoot: string,
  options?: { disableGpu?: boolean; hidden?: boolean; folderDir?: string; prefix?: string },
): Promise<IsolatedScopeSession> {
  const dataDir = mkdtempSync(join(tmpdir(), options?.prefix ?? "scope-ui-inspect-"));
  const homeDir = join(dataDir, "home");
  const ownsFolder = !options?.folderDir;
  const folderDir = options?.folderDir ?? join(dataDir, "work", "app");
  seedSyntheticHome(homeDir);
  seedSyntheticFolder(folderDir);

  const settingsDir = join(dataDir, "desktop");
  const connectionFile = join(dataDir, "connection.json");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "ELECTRON_RUN_AS_NODE") env[key] = value;
  }
  delete env.SCOPE_ENDPOINT;
  delete env.SCOPE_TOKEN;
  delete env.SCOPE_TOKEN_FILE;
  Object.assign(env, {
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: join(homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(homeDir, "AppData", "Local"),
    SCOPE_CONNECTION_FILE: connectionFile,
    SCOPE_DESKTOP_DATA_DIR: settingsDir,
    SCOPE_DATA_DIR: join(settingsDir, "artifacts"),
    SCOPE_PORT: "0",
    SCOPE_SESSION_CREDENTIALS: "1",
    SCOPE_MEMORY_DIR: join(dataDir, "memory"),
    SCOPE_TEST_SCRIPTED_CHAT: "1",
    SCOPE_TEST_HIDE_WINDOW: (options?.hidden ?? process.platform === "darwin") ? "1" : "0",
  });

  const display = process.platform === "linux" ? await testDisplay() : undefined;
  if (display) env.DISPLAY = display.display;

  // The graphics card redraws the part under the pointer with slightly different edges than
  // it drew the whole window with, which the probes would report as a state that stayed on.
  const args = [resolve(appRoot, "apps", "desktop"), "--disable-gpu-rasterization"];
  if (options?.disableGpu) args.push("--disable-gpu");

  const app = await _electron.launch({
    executablePath: require("electron") as string,
    args,
    env,
  });

  const close = async (succeeded: boolean) => {
    const child = app.process();
    await Promise.race([
      app.close(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("close timed out")), 10_000)),
    ]).catch(() => child.kill("SIGKILL"));
    await display?.close(succeeded);
    rmSync(dataDir, { recursive: true, force: true });
    if (ownsFolder) rmSync(folderDir, { recursive: true, force: true });
  };

  try {
    const page = await app.firstWindow();
    await page.locator(".workspace-bar").waitFor({ state: "visible", timeout: 20_000 });
    const client = await waitForConnection(connectionFile);
    await seedSyntheticArtifacts(client, folderDir);
    await page.getByRole("tab", { name: /Workshop review report/ }).waitFor({ timeout: 15_000 });
    return { app, page, client, folderDir, close };
  } catch (error) {
    await close(false);
    throw error;
  }
}
