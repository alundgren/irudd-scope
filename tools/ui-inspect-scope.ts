import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { _electron, type ElectronApplication, type Page } from "@playwright/test";
import { decodeLocalConnection } from "@irudd-scope/protocol";
import { ScopeClient } from "@irudd-scope/protocol/client";
import { testDisplay } from "./test-display.ts";
import {
  inspectPage,
  sameSize,
  setElectronWindow,
  watchErrors,
  type RunReport,
  type Size,
} from "./ui-inspect.ts";

const require = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const root = resolve(import.meta.dirname, "..");

type StateStep = (context: { page: Page; app: ElectronApplication }) => Promise<void>;

function parseSize(value: string): Size {
  const match = /^(\d+)[x×](\d+)$/.exec(value.trim());
  if (!match) throw new Error(`Bad size "${value}". Use WIDTHxHEIGHT.`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

function fileName(...parts: string[]): string {
  return `${parts
    .map((part) => part.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "") || "state")
    .join("-")}.png`;
}

async function waitForConnection(connectionFile: string, timeoutMs = 15_000): Promise<ScopeClient> {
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

function seedSyntheticHome(home: string) {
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

async function seedSyntheticArtifacts(client: ScopeClient) {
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
}

async function closeOverlays(page: Page) {
  for (let i = 0; i < 3; i++) {
    const dialog = page.locator("[role='dialog'], .tab-overflow-popup").first();
    if (!(await dialog.isVisible().catch(() => false))) break;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
  }
}

function scopeStates(): Record<string, StateStep> {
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
      // Close the second synthetic tab so Trashcan has an entry to inspect.
      const closeBtn = page.locator(".artifact-tab .tab-close").last();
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
      }
    },
    search: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await page.getByRole("dialog", { name: "Search and controls" }).waitFor({ state: "visible" });
    },
    settings: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor({
        state: "visible",
      });
      await page.getByRole("button", { name: "Retrospectives", exact: true }).click();
      await page.waitForTimeout(200);
    },
    prompts: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await page.getByRole("button", { name: "Prompts", exact: true }).click();
      await page.locator(".prompts-view").waitFor({ state: "visible" });
    },
    harnesses: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await page.getByRole("button", { name: "Harnesses", exact: true }).click();
      await page.locator(".harnesses-matrix").waitFor({ state: "visible", timeout: 10_000 });
    },
    sessions: async ({ page }) => {
      await closeOverlays(page);
      await page.getByRole("button", { name: "Search and controls" }).click();
      await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
      await page.locator(".sessions-threads").waitFor({ state: "visible", timeout: 10_000 });
    },
  };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      sizes: { type: "string", default: "1920x1080,1440x900" },
      states: { type: "string" },
      screenshots: { type: "string", default: join(root, ".scope-dev", "ui-inspect") },
      blur: { type: "boolean", default: false },
      "disable-gpu": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });

  const sizes = values.sizes.split(",").map(parseSize);
  const allStates = scopeStates();
  const stateNames = values.states
    ? values.states.split(",").map((name) => name.trim())
    : Object.keys(allStates);
  for (const name of stateNames) {
    if (!(name in allStates)) {
      throw new Error(`Unknown state "${name}". Available: ${Object.keys(allStates).join(", ")}`);
    }
  }
  if (values.screenshots) mkdirSync(values.screenshots, { recursive: true });

  const dataDir = mkdtempSync(join(tmpdir(), "scope-ui-inspect-"));
  const homeDir = join(dataDir, "home");
  seedSyntheticHome(homeDir);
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
    SCOPE_CONNECTION_FILE: connectionFile,
    SCOPE_DESKTOP_DATA_DIR: settingsDir,
    SCOPE_DATA_DIR: join(settingsDir, "artifacts"),
    SCOPE_PORT: "0",
    SCOPE_SESSION_CREDENTIALS: "1",
    SCOPE_MEMORY_DIR: join(dataDir, "memory"),
    SCOPE_TEST_SCRIPTED_CHAT: "1",
    SCOPE_TEST_HIDE_WINDOW: "0",
  });

  const display = process.platform === "linux" ? await testDisplay() : undefined;
  if (display) env.DISPLAY = display.display;

  const args = [resolve(root, "apps", "desktop")];
  if (values["disable-gpu"]) args.push("--disable-gpu");

  const app = await _electron.launch({
    executablePath: require("electron") as string,
    args,
    env,
  });

  const reports: RunReport[] = [];
  let succeeded = false;
  try {
    const page = await app.firstWindow();
    const errors = watchErrors(page);
    await page.locator(".workspace-bar").waitFor({ state: "visible", timeout: 15_000 });
    const client = await waitForConnection(connectionFile);
    await seedSyntheticArtifacts(client);
    await page.getByRole("tab", { name: /Workshop review report/ }).waitFor({ timeout: 10_000 });

    const renderer = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "no WebGL";
    });

    for (const target of stateNames) {
      await allStates[target]!({ page, app });
      for (const size of sizes) {
        const measured = await setElectronWindow(app, page, size, 1);
        const label = `${size.width}x${size.height}`;
        const screenshot = values.screenshots
          ? join(values.screenshots, fileName(target, label))
          : undefined;
        const report = await inspectPage(
          page,
          {
            minText: 12,
            minTarget: 18,
            chrome: ".workspace-bar",
            primary: ".fm-btn--primary",
            ignore: ".excalidraw, iframe",
            ready: ".workspace-bar",
            settleMs: 250,
            screenshot,
            blur: values.blur,
          },
          errors,
        );
        const notApplied = sameSize(measured, size)
          ? undefined
          : `window stayed at ${measured.width}x${measured.height}`;
        report.observations.push({ kind: "renderer", where: "window", detail: renderer });
        reports.push({
          target,
          requested: label,
          measured: `${measured.width}x${measured.height}`,
          zoom: 1,
          ...report,
          incomplete: report.incomplete ?? notApplied,
        });
      }
    }
    succeeded = true;
  } finally {
    const child = app.process();
    await Promise.race([
      app.close(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("close timed out")), 10_000)),
    ]).catch(() => child.kill("SIGKILL"));
    await display?.close(succeeded);
    rmSync(dataDir, { recursive: true, force: true });
  }

  if (values.json) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const report of reports) {
      const size =
        report.measured === report.requested
          ? report.requested
          : `${report.requested} (measured ${report.measured})`;
      console.log(
        `\n${report.target} ${size}${report.screenshots.length ? ` → ${report.screenshots.join(", ")}` : ""}`,
      );
      if (report.incomplete) console.log(`  INCOMPLETE ${report.incomplete}`);
      for (const f of report.failures) console.log(`  FAIL ${f.kind}: ${f.where} (${f.detail})`);
      for (const o of report.observations) {
        console.log(`  note ${o.kind}: ${o.where} (${o.detail})`);
      }
    }
  }

  if (reports.some((r) => r.incomplete)) return 2;
  return reports.some((r) => r.failures.length > 0) ? 1 : 0;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
