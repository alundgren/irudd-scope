import { expect, test } from "vite-plus/test";
import {
  createFakeClaudeAgent,
  type AgentScript,
  type AgentToolResult,
} from "./canvas-chat-agent.ts";
import { PrototypeHarness } from "./canvas-prototype-harness.ts";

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

const agentScript: AgentScript = {
  inspect: [
    { call: "read_prototype" },
    { call: "read_ui_sdk_docs", arguments: { topic: "switch" } },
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
        changes: [{ action: "upsert", kind: "meta", name: "settings", defaultScreen: "home" }],
      },
    },
    { say: "Inspected." },
  ],
  fix: [
    { call: "read_prototype" },
    {
      call: "edit_prototype",
      arguments: {
        version: "@version",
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
      arguments: {
        version: "@version",
        changes: [
          { action: "remove", kind: "script", name: "broken" },
          {
            action: "patch",
            kind: "screen",
            name: "settings",
            find: "Updated preferences",
            replace: "Fixed preferences",
          },
        ],
      },
    },
    { say: "Fixed." },
  ],
};

const switchIn = (result: AgentToolResult, label: string) =>
  (JSON.parse(result.text) as { snapshot: Record<string, unknown>[] }).snapshot.find(
    (item) => item.component === "switch" && item.label === label,
  );

function expectInspectTurnResults(results: readonly AgentToolResult[], error: string) {
  const [read, docs, before, after, custom, badMeta] = results;
  const errors = expect.arrayContaining([error]);
  expect(read.content).toEqual(["text", "image"]);
  expect(read.image).toMatchObject({ png: true, width: 1280, height: 800 });
  expect(JSON.parse(read.text)).toMatchObject({
    picture: { screen: "home", width: 1280, height: 800 },
    errors,
  });
  expect(docs.isError).toBe(false);
  expect(docs.text).toContain("ui-switch");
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

async function verifyAssetSharing(harness: PrototypeHarness) {
  // Only the bundle is shared with frames that have an opaque origin.
  const sharing = await harness.page.evaluate(async () => {
    const allowed = async (url: string) =>
      (await fetch(url)).headers.get("Access-Control-Allow-Origin");
    return {
      sdk: await allowed("scope://ui-sdk/web.js"),
      runtime: await allowed("scope://ui-sdk/runtime.js"),
      app: await allowed("scope://app/index.html"),
    };
  });
  expect(sharing).toEqual({ sdk: "*", runtime: "*", app: null });
}

async function verifyLivePrototypeRuntime(harness: PrototypeHarness) {
  await harness.seed(
    "Build prototype",
    [
      { op: "put", id: "$meta", value: { type: "meta", defaultScreen: "home" } },
      {
        op: "put",
        id: "$home",
        value: { type: "screen", name: "home", title: "Home", order: "a", html: home },
      },
      {
        op: "put",
        id: "$settings",
        value: { type: "screen", name: "settings", title: "Settings", order: "b", html: settings },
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
    ],
    { waitForText: "Home", expectedErrorCount: 0 },
  );

  // The test window is hidden and the sandboxed frame runs in its own process, so pointer input
  // cannot reach it; clicks inside the prototype are dispatched to the elements instead.
  const prototype = harness.prototypeFrame();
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

  // The bridge reaches the agent in runtime.js, which sees what web.js upgraded.
  await expect
    .poll(async () => (await harness.command("prototype:snapshot")).result)
    .toContainEqual(expect.objectContaining({ component: "button", label: "Open settings" }));

  // navigate() inside the prototype moves the host's screen menu along.
  await harness.navigateInPrototype(
    () => prototype.getByRole("button", { name: "Open settings" }).dispatchEvent("click"),
    "settings",
    { expectedErrorCount: 0 },
  );
  await prototype.getByRole("switch", { name: "Airplane mode" }).dispatchEvent("click");
  await expect.poll(() => prototype.locator("#status").textContent()).toBe("airplane on");
  await prototype.getByText("Wi-Fi </script>").waitFor();

  // The agent bridge acts on and finds elements rendered by the prototype's scripts.
  const acted = await harness.command("prototype:act", {
    steps: [{ ref: "Wi-Fi </script>", action: "setChecked", args: [true] }],
  });
  expect(acted).toMatchObject({ ok: true, result: { ok: true } });
  await expect.poll(() => prototype.locator("#status").textContent()).toBe("wifi on");
  const found = await harness.command("prototype:query", { text: "Wi-Fi" });
  expect(found.result).toContainEqual(
    expect.objectContaining({ component: "switch", checked: true }),
  );

  // Escape stays inside the prototype card, so dismissing the prototype's own menus never
  // leaves it. Keys inside the frame never reach the workspace; this one is from the toolbar.
  await harness.tools().getByRole("button", { name: "Reload" }).focus();
  await harness.page.keyboard.press("Escape");
  await harness.page.waitForTimeout(300);
  await harness.editor().getByRole("heading", { name: "UI prototype", exact: true }).waitFor();

  // Reload starts the prototype over on the same screen.
  await harness.reload({ waitForText: "Nothing changed", expectedErrorCount: 0 });

  await harness.selectScreen("home", { expectedErrorCount: 0 });
  await harness.selectViewport("mobile", { expectedErrorCount: 0 });
  await harness.selectViewport("desktop", { expectedErrorCount: 0 });
  await harness.selectViewport("fit", { expectedErrorCount: 0 });
}

async function verifyErrorsAndLiveEdits(harness: PrototypeHarness) {
  const prototype = harness.prototypeFrame();

  // Uncaught errors show in a compact indicator until cleared or the prototype starts over.
  await prototype.getByRole("button", { name: "Break" }).dispatchEvent("click");
  await harness.assertInvariants({ expectedErrorCount: 1 });
  const errorLog = await harness.openErrorLog();
  await errorLog.getByText("Prototype button failed").waitFor();
  expect((await harness.command("prototype:errors")).result).toEqual([
    expect.stringContaining("Prototype button failed"),
  ]);
  await harness.clearErrors();
  await harness.reload({ expectedErrorCount: 0 });

  // Links to the web open in the default browser, not in the frame.
  await prototype.getByRole("link", { name: "Help" }).dispatchEvent("click");
  await expect.poll(() => harness.externalLinks()).toEqual(["https://example.com/prototype-help"]);
  await harness.assertInvariants({ activeScreen: "home", expectedErrorCount: 0 });

  // A content change rebuilds the frame with non-zero inner layout and keeps the active screen.
  await harness.selectScreen("settings", { expectedErrorCount: 0 });
  await harness.seed(
    "Rename settings",
    [
      {
        op: "set",
        id: (await harness.recordId("screen", "settings"))!,
        fields: { title: "Preferences", html: settings.replace("Settings", "Preferences") },
      },
    ],
    { waitForText: "Preferences", activeScreen: "settings", expectedErrorCount: 0 },
  );

  // A script that cannot load shows as an error too, instead of leaving the frame silent.
  await harness.seed(
    "Add broken script",
    [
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
    ],
    { expectedErrorCount: 1 },
  );
  const brokenLog = await harness.openErrorLog();
  await brokenLog.getByText("The script broken could not load.").waitFor();
}

async function verifyCardChatAndAgent(harness: PrototypeHarness) {
  await harness.enableCardChat({ expectedErrorCount: 1 });

  // Opening a covering dialog hides the native chat WebContentsView; closing restores it.
  await harness.openSettings();
  await harness.closeSettings({ expectedErrorCount: 1 });

  // Turn 1: read, docs, offscreen inspect, and a refused edit leave the card and history untouched.
  const inspectTurn = await harness.sendChatTurn("inspect the prototype", {
    expectReply: "Inspected.",
    expectToolError: 'The meta record has no name. Leave "name" out',
    expectCardChanged: false,
    expectedErrorCount: 1,
  });
  expect(await harness.agent!.declaredTools()).toEqual([
    "read_prototype",
    "edit_prototype",
    "read_ui_sdk_docs",
    "inspect_prototype",
  ]);
  expectInspectTurnResults(inspectTurn.toolResults, "The script broken could not load.");

  // Reloading or rebuilding the prototype iframe must keep the chat WebContentsView visible
  // and aligned, and the rebuilt iframe laid out.
  await harness.reload({ waitForText: "Preferences", expectedErrorCount: 1 });
  await harness.seed(
    "Update settings heading",
    [
      {
        op: "set",
        id: (await harness.recordId("screen", "settings"))!,
        fields: { html: settings.replace("Settings", "Updated preferences") },
      },
    ],
    { waitForText: "Updated preferences", expectedErrorCount: 1 },
  );

  // Turn 2: an agent hits a refused patch, then commits a valid fix, and Undo turn reverts it.
  const fixTurn = await harness.sendChatTurn("fix the prototype", {
    expectReply: "Fixed.",
    expectToolError: "The find text is not in the html of screen settings",
    expectCardChanged: true,
    expectedHistoryDelta: 1,
    waitForText: "Fixed preferences",
    expectedErrorCount: 0,
  });
  expect(fixTurn.toolResults.map((entry) => [entry.tool, entry.isError])).toEqual([
    ["read_prototype", false],
    ["edit_prototype", true],
    ["edit_prototype", false],
  ]);

  await harness.undoLastTurn({
    expectedContent: fixTurn.before.content,
    waitForText: "Updated preferences",
    expectedErrorCount: 1,
  });
}

async function verifyBoardAndReopen(harness: PrototypeHarness) {
  // The board shows a PNG of the default screen captured offscreen, runs no frame itself,
  // and hides the native card chat view.
  await harness.returnToBoard();
  const thumbnail = harness
    .board()
    .getByRole("group", { name: "UI prototype", exact: true })
    .getByRole("img", { name: "Home screen, 2 screens" });
  await thumbnail.waitFor();
  expect(await thumbnail.getAttribute("src")).toMatch(/^data:image\/png;base64,/);

  // Reopening the card restores both the laid-out prototype frame and the native chat view.
  await harness.openCard({ expectedErrorCount: 1 });
  await harness.returnToBoard();
}

test(
  "a UI prototype card runs live in a sandboxed frame, card chat inspects it offscreen, and the board shows its thumbnail",
  { tags: ["no-lost-updates"], timeout: 180_000 },
  async () => {
    const agent = await createFakeClaudeAgent(agentScript);
    const harness = await PrototypeHarness.launch({ agent });
    try {
      await verifyAssetSharing(harness);
      expect(await harness.content()).toEqual({});

      await harness.openCard();

      // Records that break the card's rules are refused and change nothing.
      await harness.expectRefusedSeed(
        "Duplicate screens",
        [
          { op: "put", id: "$a", value: { type: "screen", name: "home", order: "a", html: "" } },
          { op: "put", id: "$b", value: { type: "screen", name: "home", order: "b", html: "" } },
        ],
        "Two screen records are named home.",
      );

      await verifyLivePrototypeRuntime(harness);
      await verifyErrorsAndLiveEdits(harness);
      await verifyCardChatAndAgent(harness);
      await verifyBoardAndReopen(harness);
    } finally {
      await harness.dispose();
      await agent.dispose();
    }
  },
);
