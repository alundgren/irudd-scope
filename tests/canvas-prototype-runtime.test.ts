import { expect, test } from "vite-plus/test";
import { rm } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { desktopFixture } from "./desktop-fixture.ts";
import {
  cardContent,
  cardHistory,
  newCanvas,
  openCard,
  pane,
  seedContent,
} from "./canvas-fixture.ts";
import {
  chatSeen,
  chatTurn,
  command,
  pngSize,
  scriptChat,
  showing,
  type ChatAnswer,
  type ChatStep,
} from "./canvas-prototype-fixture.ts";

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

const turns: Record<string, ChatStep[]> = {
  "inspect the prototype": [
    { call: "read_prototype" },
    { call: "read_ui_sdk_docs", input: { topic: "switch" } },
    { call: "inspect_prototype", input: { screen: "settings", viewport: "mobile" } },
    {
      call: "inspect_prototype",
      input: {
        screen: "settings",
        viewport: "mobile",
        steps: [{ ref: "Airplane mode", action: "setChecked", args: [true] }],
      },
    },
    { call: "inspect_prototype", input: { width: 100, height: 5000, picture: false } },
    {
      call: "edit_prototype",
      input: {
        changes: [{ action: "upsert", kind: "meta", name: "settings", defaultScreen: "home" }],
      },
    },
    { say: "Inspected." },
  ],
  // The first patch names text the screen does not have; the second edit is the fix.
  "fix the prototype": [
    { call: "read_prototype" },
    {
      call: "edit_prototype",
      input: {
        changes: [
          {
            action: "patch",
            kind: "screen",
            name: "settings",
            find: "Nonexistent heading text",
            replace: "Fixed preferences",
          },
        ],
      },
    },
    {
      call: "edit_prototype",
      input: {
        changes: [
          { action: "remove", kind: "script", name: "broken" },
          {
            action: "patch",
            id: "",
            kind: "screen",
            name: "settings",
            find: "Updated preferences",
            replace: "Fixed preferences",
          },
        ],
      },
    },
    {
      say: "I've **fixed** the screen:\n\n- Updated `heading`\n- Kept [link](https://example.com) plain",
    },
  ],
};

const switchIn = (answer: ChatAnswer, label: string) =>
  (JSON.parse(answer.text) as { snapshot: Record<string, unknown>[] }).snapshot.find(
    (item) => item.component === "switch" && item.label === label,
  );

/**
 * What card chat saw: a read pictures the default screen, inspecting returns ui-sdk's snapshot
 * and a picture at the asked viewport, steps change both, and every answer reports the
 * prototype's errors.
 */
function expectInspected(answers: ChatAnswer[], error: string) {
  const [read, docs, before, after, custom, badMeta] = answers;
  const errors = expect.arrayContaining([error]);
  expect(pngSize(read.png!)).toEqual({ width: 1280, height: 800 });
  expect(JSON.parse(read.text)).toMatchObject({
    picture: { screen: "home", width: 1280, height: 800 },
    errors,
  });
  expect(docs.ok).toBe(true);
  expect(docs.text).toContain("ui-switch");
  expect(pngSize(before.png!)).toEqual({ width: 390, height: 844 });
  expect(JSON.parse(before.text)).toMatchObject({
    screen: "settings",
    viewport: { width: 390, height: 844 },
    errors,
  });
  expect(switchIn(before, "Airplane mode")).toMatchObject({ checked: false });
  expect(JSON.parse(after.text).actResult).toMatchObject({ ok: true });
  expect(switchIn(after, "Airplane mode")).toMatchObject({ checked: true });
  expect(after.png).not.toBe(before.png);
  // A custom size stays within the offscreen page, and the picture can be left out.
  expect(custom.png).toBeUndefined();
  expect(JSON.parse(custom.text).viewport).toEqual({ width: 240, height: 1600 });
  expect(badMeta.ok).toBe(false);
}

async function idOf(page: Page, tabId: string, cardId: string, name: string) {
  const content = await cardContent(page, tabId, cardId);
  return Object.entries(content).find(
    ([, record]) => record.type === "screen" && record.name === name,
  )?.[0];
}

async function verifyResizerRecovery(page: Page, editor: ReturnType<Page["locator"]>, chat: Page) {
  const cardEditor = editor.locator(".canvas-card-editor");
  const resizer = editor.getByRole("separator", { name: "Resize chat panel" });
  const slot = editor.locator(".canvas-chat-slot");
  const center = async () => {
    const box = (await resizer.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };

  // Secondary button never enters resizing state.
  const start = await center();
  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button: "right" });
  expect(await cardEditor.getAttribute("data-resizing")).toBeNull();
  await page.mouse.up({ button: "right" });

  // Lost pointer capture clears resizing without waiting for pointerup.
  const baseWidth = (await slot.boundingBox())!.width;
  await resizer.evaluate((el: HTMLElement) => {
    const capture = (event: PointerEvent) => {
      Object.assign(globalThis, { __lastDragPointerId: event.pointerId });
      el.removeEventListener("pointerdown", capture, true);
    };
    el.addEventListener("pointerdown", capture, true);
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - 24, start.y);
  expect(await cardEditor.getAttribute("data-resizing")).toBe("true");
  const hadCapture = await resizer.evaluate((el) => {
    const id = (globalThis as { __lastDragPointerId?: number }).__lastDragPointerId;
    if (typeof id !== "number" || !el.hasPointerCapture(id)) return false;
    el.releasePointerCapture(id);
    return true;
  });
  expect(hadCapture).toBe(true);
  // Chromium delivers lostpointercapture on the next pointer event after releasePointerCapture.
  await page.mouse.move(start.x - 28, start.y);
  await expect.poll(() => cardEditor.getAttribute("data-resizing")).toBeNull();
  await page.mouse.up();
  expect((await slot.boundingBox())!.width).toBeCloseTo(baseWidth, 0);

  // Window blur during a drag clears resizing and restores card interaction.
  const blurStart = await center();
  await page.mouse.move(blurStart.x, blurStart.y);
  await page.mouse.down();
  await page.mouse.move(blurStart.x - 24, blurStart.y);
  expect(await cardEditor.getAttribute("data-resizing")).toBe("true");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect.poll(() => cardEditor.getAttribute("data-resizing")).toBeNull();
  await page.mouse.up();

  // Unmounting the resizer mid-drag (hiding chat) clears resizing so toolbar controls still work.
  const hideStart = await center();
  await page.mouse.move(hideStart.x, hideStart.y);
  await page.mouse.down();
  await page.mouse.move(hideStart.x - 24, hideStart.y);
  expect(await cardEditor.getAttribute("data-resizing")).toBe("true");
  await chat.getByRole("button", { name: "Hide chat" }).click();
  await expect.poll(() => cardEditor.getAttribute("data-resizing")).toBeNull();
  await page.mouse.up();
  await editor.getByRole("button", { name: "Show chat" }).click();
  await resizer.waitFor();

  // Normal pointer drag commits the updated width and leaves resizing cleared.
  const dragStart = await center();
  await page.mouse.move(dragStart.x, dragStart.y);
  await page.mouse.down();
  await page.mouse.move(dragStart.x - 40, dragStart.y);
  expect(await cardEditor.getAttribute("data-resizing")).toBe("true");
  await page.mouse.up();
  await expect.poll(() => cardEditor.getAttribute("data-resizing")).toBeNull();
  await expect.poll(async () => (await slot.boundingBox())!.width).toBeGreaterThan(baseWidth + 30);
}

test(
  "a UI prototype card runs live in a sandboxed frame, card chat inspects it offscreen, and the board shows its thumbnail",
  { timeout: 180_000 },
  async () => {
    const f = await desktopFixture();
    const application = await f.launch();
    try {
      await application.evaluate(({ shell }) => {
        const urls: string[] = [];
        Object.assign(globalThis, { prototypeLinks: urls });
        shell.openExternal = async (url) => void urls.push(url);
      });
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      // After each step: the frame is laid out and the native chat view is where it belongs.
      const shows = async (expected: { frame: boolean; chat: boolean }) =>
        expect(await showing(application, page)).toEqual(expected);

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
      const card = board.getByRole("group", { name: "UI prototype", exact: true });
      await card.getByText("Empty prototype").waitFor();
      const cardId = (await card.getAttribute("data-card-id"))!;
      const content = () => cardContent(page, tabId, cardId);
      const history = () => cardHistory(f.settingsDirectory, tabId, cardId);
      const seed = (label: string, ops: Parameters<typeof seedContent>[4]) =>
        seedContent(page, tabId, cardId, label, ops);
      expect(await content()).toEqual({});

      await openCard(page, "UI prototype");
      const editor = pane(page);
      const tools = editor.getByRole("toolbar", { name: "Card" });
      const choose = async (select: ReturnType<Page["locator"]>, option: string) => {
        await select.click();
        await page.getByRole("option", { name: option, exact: true }).click();
      };
      const viewport = tools.getByRole("combobox", { name: "Viewport", exact: true });
      await editor.getByText("This prototype has no screens yet.").waitFor();
      await viewport.waitFor();
      expect(await tools.getByRole("combobox", { name: "Screen", exact: true }).count()).toBe(0);
      expect(await tools.getByRole("heading").count()).toBe(0);
      expect(await tools.getByRole("button", { name: "Undo" }).count()).toBe(0);
      expect(await tools.getByRole("button", { name: "Redo" }).count()).toBe(0);
      expect(await tools.getByRole("button", { name: "Reload" }).count()).toBe(0);
      await shows({ frame: true, chat: false });

      // Records that break the card's rules are refused and change nothing.
      await expect(
        seed("Duplicate screens", [
          { op: "put", id: "$a", value: { type: "screen", name: "home", order: "a", html: "" } },
          { op: "put", id: "$b", value: { type: "screen", name: "home", order: "b", html: "" } },
        ]),
      ).rejects.toThrow("Two screen records are named home.");
      expect(await content()).toEqual({});

      await seed("Build prototype", [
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
      const heading = (name: string) => prototype.getByRole("heading", { name });
      await heading("Home").waitFor();
      await shows({ frame: true, chat: false });
      await expect
        .poll(async () => JSON.parse((await prototype.locator("#checks").textContent()) || "{}"))
        .toEqual({
          parentScope: "SecurityError",
          order: "registered",
          imports: true,
          sdkStyles: true,
          appFiles: false,
        });
      expect(await heading("Home").evaluate((h) => getComputedStyle(h).color)).toBe("rgb(1, 2, 3)");
      const screen = tools.getByRole("combobox", { name: "Screen", exact: true });

      // The bridge reaches the agent in runtime.js, which sees what web.js upgraded.
      await expect
        .poll(async () => (await command(page, "prototype:snapshot")).result)
        .toContainEqual(expect.objectContaining({ component: "button", label: "Open settings" }));

      // navigate() inside the prototype moves the host's screen menu along.
      await prototype.getByRole("button", { name: "Open settings" }).dispatchEvent("click");
      await heading("Settings").waitFor();
      await expect.poll(() => screen.textContent()).toBe("Settings");
      await shows({ frame: true, chat: false });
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
      await viewport.focus();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      await tools.getByRole("button", { name: "Board" }).waitFor();
      await shows({ frame: true, chat: false });

      await choose(screen, "Home");
      await heading("Home").waitFor();
      await shows({ frame: true, chat: false });

      // Fixed viewports keep their size, scaled down to fit and centered.
      const iframe = editor.locator("iframe.prototype-frame");
      const inner = () =>
        iframe.evaluate((element: HTMLIFrameElement) => [
          element.offsetWidth,
          element.offsetHeight,
        ]);
      const fit = (await iframe.boundingBox())!;
      await choose(viewport, "Mobile 390×844");
      await expect.poll(inner).toEqual([390, 844]);
      await shows({ frame: true, chat: false });
      const mobile = (await iframe.boundingBox())!;
      const stage = (await editor.locator(".prototype-stage").boundingBox())!;
      expect(mobile.width).toBeLessThanOrEqual(390.5);
      expect(mobile.width / mobile.height).toBeCloseTo(390 / 844, 2);
      const offCenter = mobile.x + mobile.width / 2 - (stage.x + stage.width / 2);
      expect(Math.abs(offCenter)).toBeLessThan(2);
      await choose(viewport, "Desktop 1280×800");
      await expect.poll(inner).toEqual([1280, 800]);
      await shows({ frame: true, chat: false });
      await choose(viewport, "Fit");
      await expect.poll(async () => (await iframe.boundingBox())!.width).toBeCloseTo(fit.width, 0);
      await shows({ frame: true, chat: false });

      // Zooming out in Fit widens the frame's logical viewport to fit more of the screen, and
      // resetting returns to 100%.
      const viewBar = tools.getByRole("group", { name: "View" });
      const zoomOut = viewBar.getByRole("button", { name: "Zoom out" });
      const resetZoom = viewBar.getByRole("button", { name: "Reset zoom" });
      const fitInnerWidth = (await inner())[0];
      expect(await resetZoom.textContent()).toBe("100%");
      await zoomOut.click();
      await expect.poll(() => resetZoom.textContent()).toBe("90%");
      await expect.poll(async () => (await inner())[0]).toBeGreaterThan(fitInnerWidth);
      await shows({ frame: true, chat: false });
      await resetZoom.click();
      await expect.poll(() => resetZoom.textContent()).toBe("100%");
      await expect.poll(async () => (await iframe.boundingBox())!.width).toBeCloseTo(fit.width, 0);
      await shows({ frame: true, chat: false });

      // Stowing the unified toolbar hides it into the brass end-cap, and an uncaught prototype
      // error automatically opens it again so the error indicator stays visible.
      await editor.getByRole("button", { name: "Hide tools" }).click();
      await editor.getByRole("button", { name: "Show tools" }).waitFor();
      await prototype.getByRole("button", { name: "Break" }).dispatchEvent("click");
      await editor.getByRole("button", { name: "Hide tools" }).waitFor();
      const errors = tools.getByRole("button", { name: "1 error" });
      const errorLog = tools.getByRole("log", { name: "Prototype errors" });
      await errors.click();
      await errorLog.getByText("Prototype button failed").waitFor();
      expect((await command(page, "prototype:errors")).result).toEqual([
        expect.stringContaining("Prototype button failed"),
      ]);
      await errorLog.getByRole("button", { name: "Clear prototype errors" }).click();
      await expect.poll(() => errors.count()).toBe(0);
      await shows({ frame: true, chat: false });

      // Links to the web open in the default browser, not in the frame.
      await prototype.getByRole("link", { name: "Help" }).dispatchEvent("click");
      await expect
        .poll(() =>
          application.evaluate(
            () => (globalThis as unknown as { prototypeLinks: string[] }).prototypeLinks,
          ),
        )
        .toEqual(["https://example.com/prototype-help"]);
      await shows({ frame: true, chat: false });

      // A content change rebuilds the frame and keeps the screen that was showing.
      await choose(screen, "Settings");
      await heading("Settings").waitFor();
      await seed("Rename settings", [
        {
          op: "set",
          id: (await idOf(page, tabId, cardId, "settings"))!,
          fields: { title: "Preferences", html: settings.replace("Settings", "Preferences") },
        },
      ]);
      await heading("Preferences").waitFor();
      await shows({ frame: true, chat: false });
      expect(await screen.textContent()).toBe("Preferences");

      // A script that cannot load shows as an error too, instead of leaving the frame silent.
      await seed("Add broken script", [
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
      await errors.click();
      await errorLog.getByText("The script broken could not load.").waitFor();

      // Card chat turns on in Settings, and its panel steps aside while a dialog is open.
      const openSettings = async () => {
        await page.keyboard.press("ControlOrMeta+,");
        await page.getByLabel("Search settings").waitFor();
      };
      const closeSettings = async () => {
        await page.keyboard.press("Escape");
        await page.getByLabel("Search settings").waitFor({ state: "detached" });
      };
      await openSettings();
      await page.getByLabel("Search settings").fill("card chat");
      const toggle = page.getByRole("switch", { name: "Card chat", exact: true });
      await toggle.focus();
      await page.keyboard.press("Space");
      await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
      await shows({ frame: true, chat: false });
      await closeSettings();
      await shows({ frame: true, chat: true });
      await openSettings();
      await shows({ frame: true, chat: false });
      await closeSettings();
      await shows({ frame: true, chat: true });
      const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;
      await scriptChat(application, turns);

      // Reading, inspecting and a refused edit leave the card as it was, and the panel shows
      // what the edit tool told the agent.
      const saved = await content();
      const steps = history();
      const inspected = await chatTurn(chat, "inspect the prototype");
      expect(await inspected.getAttribute("data-state")).toBe("done");
      await chat.locator(".chat-message-agent").filter({ hasText: "Inspected." }).waitFor();
      await chat
        .locator(".chat-tool-error")
        .filter({ hasText: 'The meta record has no name. Leave "name" out' })
        .waitFor();
      const seen = await chatSeen(application);
      expect(seen.tools).toEqual([
        "read_prototype",
        "edit_prototype",
        "read_ui_sdk_docs",
        "inspect_prototype",
      ]);
      expectInspected(seen.answers, "The script broken could not load.");
      expect(await content()).toEqual(saved);
      expect(history()).toBe(steps);
      await shows({ frame: true, chat: true });

      // Rebuilding the prototype frame leaves the chat panel showing.
      await seed("Update settings heading", [
        {
          op: "set",
          id: (await idOf(page, tabId, cardId, "settings"))!,
          fields: { html: settings.replace("Settings", "Updated preferences") },
        },
      ]);
      await heading("Updated preferences").waitFor();
      await shows({ frame: true, chat: true });

      // The agent's edit is one history step, shows in the running frame, and Undo turn takes
      // it back. Replies render Markdown safely without live links, and turn cards omit per-op
      // bullet lists.
      const updated = await content();
      const fixed = await chatTurn(chat, "fix the prototype");
      expect(await fixed.getAttribute("data-state")).toBe("done");
      expect(await fixed.locator("ul").count()).toBe(0);
      const reply = chat.locator(".chat-message-agent").last();
      await reply.locator("strong", { hasText: "fixed" }).waitFor();
      await reply.locator("code", { hasText: "heading" }).waitFor();
      await reply.locator("ul li").first().waitFor();
      expect(await reply.locator("a").count()).toBe(0);
      await chat
        .locator(".chat-tool-error")
        .filter({ hasText: "The find text is not in the html of screen settings" })
        .waitFor();
      expect((await chatSeen(application)).answers.slice(-3).map((answer) => answer.ok)).toEqual([
        true,
        false,
        true,
      ]);
      expect(history()).toBe(steps + 2);
      await heading("Fixed preferences").waitFor();
      await expect.poll(() => errors.count()).toBe(0);
      await shows({ frame: true, chat: true });

      // The chat sidebar can be resized with its separator and hidden/reopened without closing
      // the card.
      const resizer = editor.getByRole("separator", { name: "Resize chat panel" });
      const beforeChatWidth = (await editor.locator(".canvas-chat-slot").boundingBox())!.width;
      await resizer.focus();
      await page.keyboard.press("Shift+ArrowLeft");
      await expect
        .poll(async () => (await editor.locator(".canvas-chat-slot").boundingBox())!.width)
        .toBeGreaterThan(beforeChatWidth + 30);
      await shows({ frame: true, chat: true });
      const resizedChatWidth = (await editor.locator(".canvas-chat-slot").boundingBox())!.width;
      await chat.getByRole("button", { name: "Hide chat" }).click();
      await shows({ frame: true, chat: false });
      await editor.getByRole("button", { name: "Show chat" }).click();
      await shows({ frame: true, chat: true });
      expect((await editor.locator(".canvas-chat-slot").boundingBox())!.width).toBeCloseTo(
        resizedChatWidth,
        0,
      );
      await verifyResizerRecovery(page, editor, chat);
      await shows({ frame: true, chat: true });

      await fixed.getByRole("button", { name: "Undo turn" }).click();
      await fixed.getByText("Undone", { exact: true }).waitFor();
      await heading("Updated preferences").waitFor();
      expect(await content()).toEqual(updated);
      await shows({ frame: true, chat: true });

      // The board shows a high-DPI PNG of the default screen captured offscreen, and runs no frame itself.
      await tools.getByRole("button", { name: "Board" }).click();
      const thumbnail = board
        .getByRole("group", { name: "UI prototype", exact: true })
        .getByRole("img", { name: "Home screen, 2 screens" });
      await thumbnail.waitFor();
      const thumbnailSrc = (await thumbnail.getAttribute("src")) ?? "";
      expect(thumbnailSrc).toMatch(/^data:image\/png;base64,/);
      const thumbnailPng = thumbnailSrc.slice("data:image/png;base64,".length);
      expect(pngSize(thumbnailPng)).toEqual({ width: 2560, height: 1600 });
      expect(await board.locator("iframe").count()).toBe(0);
      await shows({ frame: false, chat: false });

      // Zooming the main window never magnifies or clips offscreen captures, and never resets
      // the main window's own zoom factor.
      await application.evaluate(({ BrowserWindow }) => {
        const main = BrowserWindow.getAllWindows().find((w) =>
          w.webContents.getURL().endsWith("/index.html"),
        );
        main?.webContents.setZoomFactor(1.25);
      });
      await seed("Add edge marker", [
        {
          op: "put",
          id: "$edge",
          value: {
            type: "style",
            name: "edge",
            order: "z",
            css: "body { margin: 0; } #edge-marker { position: fixed; top: 0; right: 0; width: 40px; height: 40px; background: rgb(255, 0, 128); }",
          },
        },
        {
          op: "set",
          id: (await idOf(page, tabId, cardId, "home"))!,
          fields: { html: `${home}<div id="edge-marker"></div>` },
        },
      ]);
      const zoomedThumb = await page.evaluate(
        ({ tabId, cardId }) => window.scope.canvasThumbnail({ tabId, cardId }),
        { tabId, cardId },
      );
      expect(zoomedThumb).not.toBeNull();
      expect(pngSize(zoomedThumb!.png)).toEqual({ width: 2560, height: 1600 });
      const markerBounds = await page.evaluate(async (png: string) => {
        const img = new Image();
        img.src = `data:image/png;base64,${png}`;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let minX = Infinity;
        let maxX = -1;
        let minY = Infinity;
        let maxY = -1;
        for (let y = 0; y < canvas.height; y++) {
          for (let x = 0; x < canvas.width; x++) {
            const o = (y * canvas.width + x) * 4;
            if (data[o] > 200 && data[o + 1] < 40 && data[o + 2] > 90) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        return { w: canvas.width, h: canvas.height, minX, maxX, minY, maxY };
      }, zoomedThumb!.png);
      expect(markerBounds).toEqual({
        w: 2560,
        h: 1600,
        minX: 2480,
        maxX: 2559,
        minY: 0,
        maxY: 79,
      });
      const mainZoomAfter = await application.evaluate(({ BrowserWindow }) => {
        const main = BrowserWindow.getAllWindows().find((w) =>
          w.webContents.getURL().endsWith("/index.html"),
        );
        return main?.webContents.getZoomFactor();
      });
      expect(mainZoomAfter).toBeCloseTo(1.25, 2);
      await application.evaluate(({ BrowserWindow }) => {
        const main = BrowserWindow.getAllWindows().find((w) =>
          w.webContents.getURL().endsWith("/index.html"),
        );
        main?.webContents.setZoomFactor(1);
      });

      // Mobile thumbnails capture at 2x height beyond the 1600px default window side without clipping.
      const metaId = Object.entries(await content()).find(
        ([, record]) => record.type === "meta",
      )?.[0];
      await seed("Switch to mobile viewport", [
        { op: "set", id: metaId!, fields: { viewport: "mobile" } },
      ]);
      const mobileThumb = await page.evaluate(
        ({ tabId, cardId }) => window.scope.canvasThumbnail({ tabId, cardId }),
        { tabId, cardId },
      );
      expect(mobileThumb).not.toBeNull();
      expect(pngSize(mobileThumb!.png)).toEqual({ width: 780, height: 1688 });
      await seed("Restore fit viewport", [{ op: "set", id: metaId!, fields: { viewport: "fit" } }]);

      // Opening the card again brings back the laid-out frame and the chat panel.
      await openCard(page, "UI prototype");
      await heading("Home").waitFor();
      await shows({ frame: true, chat: true });
    } finally {
      await application.close();
      await rm(f.directory, { recursive: true, force: true });
    }
  },
);
