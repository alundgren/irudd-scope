import { expect, test } from "vite-plus/test";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { desktopFixture } from "./desktop-fixture.ts";
import {
  cardContent,
  cardHistory,
  newCanvas,
  openCard,
  pane,
  seedContent,
} from "./canvas-fixture.ts";

const home = `
  <h1>Home</h1>
  <ui-button id="open-settings"><button>Open settings</button></ui-button>
  <button id="break">Break</button>
  <a href="https://example.com/prototype-help">Help</a>
  <output id="checks"></output>`;
const settings = `
  <h1>Settings</h1>
  <div id="settings-list"></div>
  <output id="status">Nothing changed</output>`;
// Runs first, the way a script defining custom behaviors registers before the app uses them.
const behaviors = `globalThis.behaviors = "registered";`;
const app = `
  import { getData, navigate, on } from "@scope/prototype";
  import * as core from "@ui-sdk/core";
  import * as web from "@ui-sdk/web";
  const list = document.querySelector("#settings-list");
  for (const item of getData("settings")) {
    const label = document.createElement("label");
    label.textContent = item.label + " ";
    const toggle = document.createElement("ui-switch");
    toggle.dataset.id = item.id;
    toggle.append(document.createElement("ui-switch-thumb"));
    label.append(toggle);
    list.append(label);
  }
  // checkedchange does not bubble, so only a capture listener hears it from the list.
  on(document, "checkedchange", "ui-switch", (event, element) => {
    document.querySelector("#status").textContent =
      element.dataset.id + " " + (event.detail.value ? "on" : "off");
  });
  document.querySelector("#open-settings").addEventListener("click", () => navigate("settings"));
  document.querySelector("#break").addEventListener("click", () => {
    throw new Error("Prototype button failed");
  });
  let parentScope;
  try {
    parentScope = typeof window.parent.scope;
  } catch (error) {
    parentScope = error.name;
  }
  const read = (url) => fetch(url).then((response) => response.ok, () => false);
  document.querySelector("#checks").textContent = JSON.stringify({
    parentScope,
    order: globalThis.behaviors,
    imports: typeof core.createAgent === "function" && typeof web.toast === "function",
    sdkStyles: await read("scope://ui-sdk/web.css"),
    appFiles: await read("scope://app/index.html"),
  });`;

type Reply = { ok: boolean; result?: unknown; error?: string };

type ToolResult = {
  event: "tool-result";
  text: string;
  isError: boolean;
  content: string[];
  image?: { png: boolean; width: number; height: number; ink: string[] };
};

/**
 * The fake claude under a made-up name, so Scope finds it the way it finds the real one, plays
 * these card tool calls when asked to inspect, and logs each answer. Scope finds programs on
 * Windows only as .exe files, so card chat runs elsewhere.
 */
async function fakeClaude(calls: { call: string; arguments?: Record<string, unknown> }[]) {
  const directory = await mkdtemp(join(tmpdir(), "scope-fake-claude-"));
  const bin = join(directory, "bin");
  await mkdir(bin);
  const name = `fnaude-${randomUUID().slice(0, 8)}`;
  const program = resolve("tests/fixtures/fake-claude/fake-claude.mjs");
  await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`);
  await chmod(join(bin, name), 0o755);
  const log = join(directory, "log.jsonl");
  const script = join(directory, "script.json");
  await writeFile(script, JSON.stringify({ inspect: [...calls, { say: "Inspected." }] }));
  return {
    directory,
    env: {
      SCOPE_CLAUDE_COMMAND: name,
      // No test may start the person's own codex.
      SCOPE_CODEX_COMMAND: `fnodex-${randomUUID().slice(0, 8)}`,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      FAKE_CLAUDE_LOG: log,
      FAKE_CLAUDE_SCRIPT: script,
      TMPDIR: directory,
    },
    async log() {
      return (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; names?: string[] });
    },
  };
}

/** Turns on card chat in Settings and returns its web view once shown. */
async function openCardChat(application: ElectronApplication, page: Page) {
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByLabel("Search settings").fill("card chat");
  const toggle = page.getByRole("switch", { name: "Card chat", exact: true });
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
  await page.keyboard.press("Escape");
  await page.getByLabel("Search settings").waitFor({ state: "detached" });
  const find = () =>
    application.windows().find((window) => window.url() === "scope://app/chat.html");
  await expect.poll(() => find() !== undefined).toBe(true);
  return find()!;
}

/** Asks the open card's chat to inspect, and waits for it. */
async function inspectInChat(chat: Page) {
  const field = chat.getByLabel("Message", { exact: true });
  await expect.poll(() => field.isEnabled()).toBe(true);
  await field.fill("inspect the prototype");
  await field.press("Enter");
  await chat.locator(".chat-message-agent").filter({ hasText: "Inspected." }).waitFor();
}

const switchIn = (result: ToolResult, label: string) =>
  (JSON.parse(result.text) as { snapshot: Record<string, unknown>[] }).snapshot.find(
    (item) => item.component === "switch" && item.label === label,
  );

/**
 * What card chat saw: a read pictures the default screen, inspecting returns ui-sdk's snapshot
 * and a picture at the asked viewport, steps change both, and every answer reports the
 * prototype's errors. None of it changes the card.
 */
function expectInspected(entries: { event: string; names?: string[] }[], error: string) {
  expect(entries.find((entry) => entry.event === "tools")?.names).toEqual([
    "read_prototype",
    "edit_prototype",
    "read_ui_sdk_docs",
    "inspect_prototype",
  ]);
  const [read, before, after, custom, badMeta] = entries.filter(
    (entry): entry is ToolResult => entry.event === "tool-result",
  );
  const errors = expect.arrayContaining([error]);
  expect(read.content).toEqual(["text", "image"]);
  expect(read.image).toMatchObject({ png: true, width: 1280, height: 800 });
  expect(JSON.parse(read.text)).toMatchObject({
    picture: { screen: "home", width: 1280, height: 800 },
    errors,
  });
  expect(before.image).toMatchObject({ png: true, width: 390, height: 844 });
  expect(JSON.parse(before.text)).toMatchObject({
    screen: "settings",
    viewport: { width: 390, height: 844 },
    errors,
  });
  expect(switchIn(before, "Airplane mode")).toMatchObject({ checked: false });
  expect(JSON.parse(after.text).actResult).toMatchObject({ ok: true });
  expect(switchIn(after, "Airplane mode")).toMatchObject({ checked: true });
  expect(after.image!.ink).not.toEqual(before.image!.ink);
  // A custom size stays within the offscreen page, and the picture can be left out.
  expect(custom.content).toEqual(["text"]);
  expect(JSON.parse(custom.text).viewport).toEqual({ width: 240, height: 1600 });
  expect(badMeta.isError).toBe(true);
  expect(badMeta.text).toContain('The meta record has no name. Leave "name" out');
}

/** Sends a bridge command to the open prototype's frame, the way the host drives it. */
function command(page: Page, type: string, input?: unknown) {
  return page.evaluate(
    ({ type, input }) => {
      const frame = document.querySelector<HTMLIFrameElement>(
        '[role="tabpanel"]:not([hidden]) iframe.prototype-frame',
      )!;
      const id = crypto.randomUUID();
      return new Promise<Reply>((resolve) => {
        const listener = (event: MessageEvent) => {
          if (event.source !== frame.contentWindow || event.data?.id !== id) return;
          window.removeEventListener("message", listener);
          resolve(event.data);
        };
        window.addEventListener("message", listener);
        frame.contentWindow!.postMessage({ type, id, input }, "*");
      });
    },
    { type, input },
  );
}

test(
  "a UI prototype card runs live in a sandboxed frame, card chat inspects it offscreen, and the board shows its thumbnail",
  { tags: ["no-lost-updates"], timeout: 180_000 },
  async () => {
    const claude = await fakeClaude([
      { call: "read_prototype" },
      { call: "inspect_prototype", arguments: { screen: "settings", viewport: "mobile" } },
      {
        call: "inspect_prototype",
        arguments: {
          screen: "settings",
          viewport: "mobile",
          steps: [{ ref: "Airplane mode", action: "setChecked", args: [true] }],
        },
      },
      { call: "inspect_prototype", arguments: { width: 100, height: 5000, picture: false } },
      {
        call: "edit_prototype",
        arguments: {
          summary: "Name meta",
          changes: [{ action: "upsert", kind: "meta", name: "settings", defaultScreen: "home" }],
        },
      },
    ]);
    const f = await desktopFixture({ hideInitialPrompts: true, env: claude.env });
    const application = await f.launch();
    try {
      await application.evaluate(({ shell }) => {
        const urls: string[] = [];
        Object.assign(globalThis, { prototypeLinks: urls });
        shell.openExternal = async (url) => void urls.push(url);
      });
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();

      // Only the bundle is shared with frames that have an opaque origin.
      const sharing = await page.evaluate(async () => {
        const allowed = async (url: string) =>
          (await fetch(url)).headers.get("Access-Control-Allow-Origin");
        return {
          sdk: await allowed("scope://ui-sdk/web.js"),
          runtime: await allowed("scope://ui-sdk/runtime.js"),
          app: await allowed("scope://app/index.html"),
        };
      });
      expect(sharing).toEqual({ sdk: "*", runtime: "*", app: null });

      const tabId = await newCanvas(page, "Prototypes");
      const board = pane(page);
      await board.getByRole("button", { name: "Add card" }).click();
      await board.getByRole("menuitem", { name: "UI prototype" }).click();
      const frame = board.getByRole("group", { name: "UI prototype", exact: true });
      await frame.getByText("Empty prototype").waitFor();
      const cardId = (await frame.getAttribute("data-card-id"))!;
      expect(await cardContent(page, tabId, cardId)).toEqual({});

      await openCard(page, "UI prototype");
      const editor = pane(page);
      const tools = editor.getByRole("toolbar", { name: "Card" });
      await editor.getByText("This prototype has no screens yet.").waitFor();
      await tools.getByRole("button", { name: "Reload" }).waitFor();
      expect(await tools.getByLabel("Screen", { exact: true }).count()).toBe(0);

      // Records that break the card's rules are refused and change nothing.
      await expect(
        seedContent(page, tabId, cardId, "Duplicate screens", [
          { op: "put", id: "$a", value: { type: "screen", name: "home", order: "a", html: "" } },
          { op: "put", id: "$b", value: { type: "screen", name: "home", order: "b", html: "" } },
        ]),
      ).rejects.toThrow("Two screen records are named home.");
      expect(await cardContent(page, tabId, cardId)).toEqual({});

      await seedContent(page, tabId, cardId, "Build prototype", [
        { op: "put", id: "$meta", value: { type: "meta", defaultScreen: "home" } },
        {
          op: "put",
          id: "$home",
          value: { type: "screen", name: "home", title: "Home", order: "a", html: home },
        },
        {
          op: "put",
          id: "$settings",
          value: {
            type: "screen",
            name: "settings",
            title: "Settings",
            order: "b",
            html: settings,
          },
        },
        {
          op: "put",
          id: "$style",
          value: { type: "style", name: "theme", order: "a", css: "h1 { color: rgb(1, 2, 3); }" },
        },
        {
          op: "put",
          id: "$behaviors",
          value: { type: "script", name: "behaviors", order: "a", js: behaviors },
        },
        { op: "put", id: "$app", value: { type: "script", name: "app", order: "b", js: app } },
        {
          op: "put",
          id: "$data",
          value: {
            type: "data",
            name: "settings",
            json: [
              { id: "airplane", label: "Airplane mode" },
              { id: "wifi", label: "Wi-Fi </script>" },
            ],
          },
        },
      ]);

      // The test window is hidden and the sandboxed frame runs in its own process, so pointer input
      // cannot reach it; clicks inside the prototype are dispatched to the elements instead.
      const prototype = editor.frameLocator("iframe.prototype-frame");
      const frameElement = editor.locator("iframe.prototype-frame");
      expect(await frameElement.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
      // The scope scheme serves any host to any frame, so the frame's policy is what keeps it to
      // the bundle: every scope source it names is scope://ui-sdk.
      const policy = (await frameElement.getAttribute("csp")) ?? "";
      expect(policy).toMatch(/^default-src 'none'/);
      expect(new Set(policy.match(/scope:[^\s;]*/g))).toEqual(new Set(["scope://ui-sdk"]));
      await prototype.getByRole("heading", { name: "Home" }).waitFor();
      await expect
        .poll(async () => JSON.parse((await prototype.locator("#checks").textContent()) || "{}"))
        .toEqual({
          parentScope: "SecurityError",
          order: "registered",
          imports: true,
          sdkStyles: true,
          appFiles: false,
        });
      expect(
        await prototype
          .getByRole("heading", { name: "Home" })
          .evaluate((h) => getComputedStyle(h).color),
      ).toBe("rgb(1, 2, 3)");
      const screen = tools.getByLabel("Screen", { exact: true });
      await expect.poll(() => screen.inputValue()).toBe("home");

      // The bridge reaches the agent in runtime.js, which sees what web.js upgraded.
      await expect
        .poll(async () => (await command(page, "prototype:snapshot")).result)
        .toContainEqual(expect.objectContaining({ component: "button", label: "Open settings" }));

      // navigate() inside the prototype moves the host's screen menu along.
      await prototype.getByRole("button", { name: "Open settings" }).dispatchEvent("click");
      await prototype.getByRole("heading", { name: "Settings" }).waitFor();
      await expect.poll(() => screen.inputValue()).toBe("settings");
      await prototype.getByRole("switch", { name: "Airplane mode" }).dispatchEvent("click");
      await expect.poll(() => prototype.locator("#status").textContent()).toBe("airplane on");
      await prototype.getByText("Wi-Fi </script>").waitFor();

      // The agent bridge acts on and finds elements rendered by the prototype's scripts.
      const acted = await command(page, "prototype:act", {
        steps: [{ ref: "Wi-Fi </script>", action: "setChecked", args: [true] }],
      });
      expect(acted).toMatchObject({ ok: true, result: { ok: true } });
      await expect.poll(() => prototype.locator("#status").textContent()).toBe("wifi on");
      const found = await command(page, "prototype:query", { text: "Wi-Fi" });
      expect(found.result).toContainEqual(
        expect.objectContaining({ component: "switch", checked: true }),
      );

      // Escape stays inside the prototype card, so dismissing the prototype's own menus never
      // leaves it. Keys inside the frame never reach the workspace; this one is from the toolbar.
      await tools.getByRole("button", { name: "Reload" }).focus();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      await editor.getByRole("heading", { name: "UI prototype", exact: true }).waitFor();

      // Reload starts the prototype over on the same screen.
      await tools.getByRole("button", { name: "Reload" }).click();
      await expect.poll(() => prototype.locator("#status").textContent()).toBe("Nothing changed");
      await expect(prototype.getByRole("heading", { name: "Settings" }).isVisible()).resolves.toBe(
        true,
      );

      await screen.selectOption("home");
      await prototype.getByRole("heading", { name: "Home" }).waitFor();
      await expect(prototype.getByRole("heading", { name: "Settings" }).isVisible()).resolves.toBe(
        false,
      );

      // Fixed viewports keep their size, scaled down to fit and centered.
      const viewport = tools.getByLabel("Viewport", { exact: true });
      const iframe = editor.locator("iframe.prototype-frame");
      const inner = () =>
        iframe.evaluate((element: HTMLIFrameElement) => [
          element.offsetWidth,
          element.offsetHeight,
        ]);
      const fit = (await iframe.boundingBox())!;
      await viewport.selectOption("mobile");
      await expect.poll(inner).toEqual([390, 844]);
      const mobile = (await iframe.boundingBox())!;
      const stage = (await editor.locator(".prototype-stage").boundingBox())!;
      expect(mobile.width).toBeLessThanOrEqual(390.5);
      expect(mobile.width / mobile.height).toBeCloseTo(390 / 844, 2);
      const offCenter = mobile.x + mobile.width / 2 - (stage.x + stage.width / 2);
      expect(Math.abs(offCenter)).toBeLessThan(2);
      await viewport.selectOption("desktop");
      await expect.poll(inner).toEqual([1280, 800]);
      await viewport.selectOption("fit");
      await expect.poll(async () => (await iframe.boundingBox())!.width).toBeCloseTo(fit.width, 0);

      // Uncaught errors show in a compact indicator until the prototype starts over.
      await prototype.getByRole("button", { name: "Break" }).dispatchEvent("click");
      const errors = tools.getByRole("button", { name: "1 error" });
      await errors.click();
      await tools
        .getByRole("log", { name: "Prototype errors" })
        .getByText("Prototype button failed")
        .waitFor();
      expect((await command(page, "prototype:errors")).result).toEqual([
        expect.stringContaining("Prototype button failed"),
      ]);
      await tools.getByRole("button", { name: "Reload" }).click();
      await expect.poll(() => errors.count()).toBe(0);

      // Links to the web open in the default browser, not in the frame.
      await prototype.getByRole("link", { name: "Help" }).dispatchEvent("click");
      await expect
        .poll(() =>
          application.evaluate(
            () => (globalThis as unknown as { prototypeLinks: string[] }).prototypeLinks,
          ),
        )
        .toEqual(["https://example.com/prototype-help"]);
      await prototype.getByRole("heading", { name: "Home" }).waitFor();

      // A content change rebuilds the frame and keeps the screen that was showing.
      await screen.selectOption("settings");
      await prototype.getByRole("heading", { name: "Settings" }).waitFor();
      await seedContent(page, tabId, cardId, "Rename settings", [
        {
          op: "set",
          id: (await idOf(page, tabId, cardId, "settings"))!,
          fields: { title: "Preferences", html: settings.replace("Settings", "Preferences") },
        },
      ]);
      await prototype.getByRole("heading", { name: "Preferences" }).waitFor();
      await expect.poll(() => screen.inputValue()).toBe("settings");

      // A script that cannot load shows as an error too, instead of leaving the frame silent.
      await seedContent(page, tabId, cardId, "Add broken script", [
        {
          op: "put",
          id: "$broken",
          value: {
            type: "script",
            name: "broken",
            order: "c",
            js: 'import "scope://ui-sdk/missing.js";',
          },
        },
      ]);
      await tools.getByRole("button", { name: "1 error" }).click();
      await tools
        .getByRole("log", { name: "Prototype errors" })
        .getByText("The script broken could not load.")
        .waitFor();

      const chat = await openCardChat(application, page);
      const chatVisible = () =>
        application.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((window) => window.webContents.getURL() === "scope://app/index.html")
            ?.contentView.children.some((child) => child.getVisible()),
        );
      await expect.poll(chatVisible).toBe(true);

      if (process.platform !== "win32") {
        const saved = await cardContent(page, tabId, cardId);
        const steps = cardHistory(f.settingsDirectory, tabId, cardId);
        await inspectInChat(chat);
        expectInspected(await claude.log(), "The script broken could not load.");
        await chat
          .locator(".chat-tool-error")
          .filter({ hasText: 'The meta record has no name. Leave "name" out' })
          .waitFor();
        expect(await cardContent(page, tabId, cardId)).toEqual(saved);
        expect(cardHistory(f.settingsDirectory, tabId, cardId)).toBe(steps);
      }

      // Reloading or rebuilding the prototype iframe must not hide the chat WebContentsView.
      await tools.getByRole("button", { name: "Reload" }).click();
      await prototype.getByRole("heading", { name: "Preferences" }).waitFor();
      expect(await chatVisible()).toBe(true);
      await seedContent(page, tabId, cardId, "Update settings heading", [
        {
          op: "set",
          id: (await idOf(page, tabId, cardId, "settings"))!,
          fields: { html: settings.replace("Settings", "Updated preferences") },
        },
      ]);
      await prototype.getByRole("heading", { name: "Updated preferences" }).waitFor();
      expect(await chatVisible()).toBe(true);

      // The board shows a PNG of the default screen captured offscreen, and runs no frame itself.
      await tools.getByRole("button", { name: "Board" }).click();
      const thumbnail = board
        .getByRole("group", { name: "UI prototype", exact: true })
        .getByRole("img", { name: "Home screen, 2 screens" });
      await thumbnail.waitFor();
      expect(await thumbnail.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
      expect(await board.locator("iframe").count()).toBe(0);
    } finally {
      await application.close();
      await rm(f.directory, { recursive: true, force: true });
      await rm(claude.directory, { recursive: true, force: true });
    }
  },
);

async function idOf(page: Page, tabId: string, cardId: string, name: string) {
  const content = await cardContent(page, tabId, cardId);
  return Object.entries(content).find(
    ([, record]) => record.type === "screen" && record.name === name,
  )?.[0];
}
