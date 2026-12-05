import { expect, test } from "vite-plus/test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { desktopFixture } from "./desktop-fixture.ts";
import {
  cardContent,
  cardHistory,
  center,
  drag,
  editorPoint,
  newCanvas,
  openCard,
  pane,
  records,
  seedCards,
  seedContent,
} from "./canvas-fixture.ts";
import {
  agentSaid,
  fakeClaude,
  inkedCells,
  inkedOver,
  openChat,
  say,
  setCardChat,
  turns,
} from "./card-chat-fixture.ts";

const box = (x: number, y: number, text: string, z: string) => ({
  type: "box",
  x,
  y,
  w: 160,
  h: 80,
  text,
  z,
});

type Claude = Awaited<ReturnType<typeof fakeClaude>>;
type Fixture = Awaited<ReturnType<typeof desktopFixture>>;
const toolResults = async (claude: Claude) =>
  (await claude.log()).flatMap((entry) => (entry.event === "tool-result" ? [entry] : []));

/** Adds a UI prototype card to the board the way the board does, and returns its ID. */
function addPrototypeCard(page: Page, tabId: string, title: string) {
  return page.evaluate(
    async ({ tabId, title }) => {
      const read = await window.scope.canvasRead(tabId);
      const frame = { x: 800, y: 0, w: 640, h: 400, z: "b" };
      const result = await window.scope.canvasChange({
        tabId,
        requestId: crypto.randomUUID().replaceAll("-", ""),
        target: { board: true },
        base: read!.board.version,
        label: "Add prototype",
        ops: [{ op: "put", id: "$card", value: { type: "prototype", title, ...frame } }],
      });
      if (!result.ok) throw new Error(result.message);
      return result.refs.$card;
    },
    { tabId, title },
  );
}

const home = "<h1>Hello</h1>\n<p>Hello there</p>\n<p>Hello again</p>";

type ToolResult = Extract<Awaited<ReturnType<Claude["log"]>>[number], { event: "tool-result" }>;

/**
 * A run starts the saved prototype offscreen on the settings screen, ticks its checkbox and
 * shows the frame; a run on a missing screen is refused.
 */
function expectRuns(run: ToolResult, nowhere: ToolResult) {
  expect(run.isError).toBe(false);
  expect(run.content).toEqual(["text", "image"]);
  expect(run.image).toMatchObject({ png: true, width: 390, height: 844 });
  // The settings screen draws its checkbox and label at the frame's top left.
  expect(run.image?.ink[0]).toContain("1");
  const ran = JSON.parse(run.text) as Record<string, unknown>;
  expect(ran).toMatchObject({
    screen: "settings",
    viewport: "mobile",
    errors: [],
    picture: { width: 390, height: 844 },
  });
  expect(ran.act).not.toHaveProperty("error");
  expect(ran.snapshot).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ component: "checkbox", label: "Email me", checked: true }),
    ]),
  );
  expect(nowhere.isError).toBe(true);
  expect(nowhere.text).toBe("There is no screen named nowhere. Its screens are home, settings.");
}

/**
 * Adds a UI prototype card, opens it, and has the chat's claude look up the ui-sdk docs, read
 * the prototype, change it in one call, run it offscreen and tick its checkbox, fail two
 * ambiguous or missing patches, and read again. Undo turn then takes the whole turn back. The
 * editor runs every version live.
 */
async function prototypeTurn(page: Page, chat: Page, claude: Claude, f: Fixture, tabId: string) {
  const cardId = await addPrototypeCard(page, tabId, "Settings page");
  const seeded = await seedContent(page, tabId, cardId, "Seed", [
    { op: "put", id: "$home", value: { type: "screen", name: "home", order: "a", html: home } },
  ]);
  const content = () => cardContent(page, tabId, cardId);
  await pane(page)
    .getByRole("toolbar", { name: "Card" })
    .getByRole("button", { name: "Board" })
    .click();
  await openCard(page, "Settings page");
  const frame = pane(page).frameLocator("iframe.prototype-frame");
  await frame.getByRole("heading", { name: "Hello" }).waitFor();
  // The chat follows the open card, so this one starts empty.
  await expect.poll(() => turns(chat, "Turn finished")).toBe(0);

  const settings =
    "<label><ui-checkbox><ui-checkbox-indicator></ui-checkbox-indicator></ui-checkbox> Email me</label>";
  await claude.script({
    settings: [
      { call: "read_ui_sdk_docs" },
      { call: "read_ui_sdk_docs", arguments: { topic: "tag:ui-checkbox" } },
      { call: "read_ui_sdk_docs", arguments: { topic: "../main.mjs" } },
      { call: "read_prototype" },
      {
        call: "edit_prototype",
        arguments: {
          version: "@version",
          changes: [
            { action: "add", kind: "screen", name: "settings", ref: "settings", html: settings },
            { action: "add", kind: "style", name: "theme", css: "h1 { color: rgb(1, 2, 3); }" },
            {
              action: "patch",
              id: "@id:home",
              find: "<h1>Hello</h1>",
              replace: "<h1>Welcome</h1>",
            },
          ],
        },
      },
      {
        call: "run_prototype",
        arguments: {
          screen: "settings",
          viewport: "mobile",
          steps: [{ ref: "Email me", action: "setChecked", args: [true] }],
        },
      },
      { call: "run_prototype", arguments: { screen: "nowhere" } },
      // "Hello" is now in two places, and "Goodbye" in none; neither patch changes anything.
      {
        call: "edit_prototype",
        arguments: { changes: [{ action: "patch", id: "@id:home", find: "Hello", replace: "Hi" }] },
      },
      {
        call: "edit_prototype",
        arguments: {
          changes: [{ action: "patch", id: "@id:home", find: "Goodbye", replace: "Hi" }],
        },
      },
      { call: "read_prototype" },
      { say: "Added a settings screen." },
    ],
  });
  const before = (await claude.log()).length;
  await say(chat, "add a settings screen");
  await agentSaid(chat, "Added a settings screen.");
  await expect.poll(() => turns(chat, "Turn finished")).toBe(1);

  // The prototype card offers its own tools, and none of them asks the person.
  const log = (await claude.log()).slice(before);
  expect(log.find((entry) => entry.event === "tools")).toEqual({
    event: "tools",
    names: ["read_prototype", "edit_prototype", "read_ui_sdk_docs", "run_prototype"],
  });
  expect(log.flatMap((entry) => (entry.event === "approval" ? [entry.behavior] : []))).toEqual(
    Array(10).fill("allow"),
  );
  expect(await chat.locator(".chat-tool-name").allTextContents()).toEqual([
    "Read ui-sdk docs",
    "Read ui-sdk docs",
    "Read ui-sdk docs",
    "Read prototype",
    "Edit prototype",
    "Run prototype",
    "Run prototype",
    "Edit prototype",
    "Edit prototype",
    "Read prototype",
  ]);
  const [index, tag, outside, read, edit, run, nowhere, ambiguous, missing, reread] = log.flatMap(
    (entry) => (entry.event === "tool-result" ? [entry] : []),
  );

  // The docs are the bundled ones for the ui-sdk version the frames run, and stay inside them.
  expect(index.isError).toBe(false);
  for (const name of ["alert-dialog", "checkbox", "segmented-control", "tag:<ui-tag>"])
    expect(index.text).toContain(name);
  expect(tag.isError).toBe(false);
  for (const text of ["<ui-checkbox>", 'data-slot: "checkbox"', "default-checked", "checkedchange"])
    expect(tag.text).toContain(text);
  expect(outside.isError).toBe(true);
  expect(outside.text).toContain("../main.mjs is not a topic");

  // A prototype read has no picture; the editor runs it instead.
  expect(read.content).toEqual(["text"]);
  const shown = JSON.parse(read.text) as Record<string, unknown>;
  expect(shown).not.toHaveProperty("picture");
  expect(shown).toMatchObject({
    title: "Settings page",
    meta: null,
    screens: [{ id: seeded.$home, name: "home", order: "a", html: home }],
    styles: [],
    scripts: [],
    data: [],
  });

  expect(edit.isError).toBe(false);
  const added = (JSON.parse(edit.text) as { refs: Record<string, string> }).refs.settings;
  expectRuns(run, nowhere);
  expect(ambiguous.isError).toBe(true);
  expect(ambiguous.text).toContain("matches 2 places in the html of screen home");
  expect(missing.isError).toBe(true);
  expect(missing.text).toContain("not in the html of screen home");
  const welcome = "<h1>Welcome</h1>\n<p>Hello there</p>\n<p>Hello again</p>";
  expect(JSON.parse(reread.text)).toMatchObject({
    screens: [
      { id: seeded.$home, name: "home", html: welcome },
      { id: added, name: "settings", html: settings },
    ],
    styles: [{ name: "theme", css: "h1 { color: rgb(1, 2, 3); }" }],
  });
  expect(Object.keys(await content())).toHaveLength(3);
  // One step for the seed and one for the agent's edit; the refused patches added nothing.
  expect(cardHistory(f.settingsDirectory, tabId, cardId)).toBe(2);

  // The editor runs the changed prototype at once.
  const heading = frame.getByRole("heading", { name: "Welcome" });
  await heading.waitFor();
  expect(await heading.evaluate((h) => getComputedStyle(h).color)).toBe("rgb(1, 2, 3)");

  // Undo turn takes back the whole edit, and the editor shows the seeded prototype again.
  const turn = chat.getByRole("listitem", { name: "Turn finished" });
  for (const change of ["Added screen settings", "Added style theme", "Patched screen home"])
    await turn.getByText(change, { exact: true }).waitFor();
  await turn.getByRole("button", { name: "Undo turn", exact: true }).click();
  await turn.getByText("Undone", { exact: true }).waitFor();
  await expect.poll(content).toEqual({
    [seeded.$home]: { type: "screen", name: "home", order: "a", html: home },
  });
  await frame.getByRole("heading", { name: "Hello" }).waitFor();
}

test.skipIf(process.platform === "win32")(
  "the chat's claude edits a boxes or prototype card with its type's card tools, and a retried edit applies once",
  { tags: ["no-lost-updates"], timeout: 240_000 },
  async () => {
    const claude = await fakeClaude("plan");
    const f = await desktopFixture({ hideInitialPrompts: true, env: claude.env });
    const application = await f.launch();
    try {
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      const tabId = await newCanvas(page, "Shop");
      const [cardId] = await seedCards(page, tabId, [
        { title: "Order flow", x: 0, y: 0, w: 640, h: 400 },
      ]);
      const seeded = await seedContent(page, tabId, cardId, "Seed", [
        { op: "put", id: "$web", value: box(0, 0, "Web app", "a1") },
        { op: "put", id: "$db", value: box(0, 140, "Orders DB", "a2") },
      ]);
      await openCard(page, "Order flow");
      await setCardChat(page, true);
      const chat = await openChat(application);

      const edit = {
        version: "@version",
        requestId: "cache-1",
        changes: [
          {
            action: "add",
            ref: "cache",
            text: "Redis",
            kind: "database",
            near: "@id:Web app",
            side: "below",
          },
          { action: "connect", from: "@id:Web app", to: "$cache", label: "reads" },
        ],
      };
      await claude.script({
        cache: [
          { call: "read_diagram" },
          { call: "edit_diagram", arguments: edit },
          // The same call again, as after a lost answer, and then the same requestId reused.
          { call: "edit_diagram", arguments: edit },
          {
            call: "edit_diagram",
            arguments: { ...edit, changes: [{ action: "add", text: "Other" }] },
          },
          { say: "Added a cache." },
        ],
      });
      await say(chat, "add a cache below the web app");
      await pane(page).locator('.boxes-agent[aria-label="Redis"]').waitFor();
      await agentSaid(chat, "Added a cache.");
      await expect.poll(() => turns(chat, "Turn finished")).toBe(1);

      // The card tools came from Scope's server and never asked the person.
      const log = await claude.log();
      expect(log.find((entry) => entry.event === "tools")).toEqual({
        event: "tools",
        names: ["read_diagram", "edit_diagram"],
      });
      expect(log.flatMap((entry) => (entry.event === "approval" ? [entry.behavior] : []))).toEqual([
        "allow",
        "allow",
        "allow",
        "allow",
      ]);
      expect(await chat.locator(".chat-card").count()).toBe(1);
      expect(await chat.locator(".chat-tool-name").allTextContents()).toEqual([
        "Read card",
        "Change card",
        "Change card",
        "Change card",
      ]);

      const [read, first, again, reused] = await toolResults(claude);
      expect(read.isError).toBe(false);
      expect(JSON.parse(read.text)).toMatchObject({
        title: "Order flow",
        // Two 160 by 220 boxes at full size, with a 24 pixel margin around them.
        picture: { width: 208, height: 268, scale: 1, left: -24, top: -24 },
        boxes: [
          { id: seeded.$web, text: "Web app" },
          { id: seeded.$db, text: "Orders DB" },
        ],
      });
      // The read also brings a PNG picture of the card, drawn as the editor draws it.
      expect(read.content).toEqual(["text", "image"]);
      expect(read.image).toMatchObject({
        mimeType: "image/png",
        png: true,
        width: 208,
        height: 268,
      });
      // Both boxes are drawn, and the margin is empty.
      const shown = JSON.parse(read.text) as {
        picture: Parameters<typeof inkedOver>[1];
        boxes: { x: number; y: number; w: number; h: number }[];
      };
      for (const box of shown.boxes)
        expect(inkedOver(read.image!.ink, shown.picture, box)).toBe(true);
      expect(read.image!.ink[0]).toBe("0".repeat(32));
      const answer = JSON.parse(first.text) as {
        refs: Record<string, string>;
        warnings: string[];
      };
      expect(first.isError).toBe(false);
      expect(answer.warnings).toEqual([
        "Placed Redis 80 lower than asked so it does not cover Orders DB.",
      ]);
      expect(again).toEqual(first);
      expect(reused.isError).toBe(true);
      expect(reused.text).toContain("already used for a different change");

      const content = await cardContent(page, tabId, cardId);
      const cache = answer.refs.cache;
      expect(Object.keys(content)).toHaveLength(4);
      expect(content[cache]).toMatchObject({
        type: "box",
        kind: "database",
        text: "Redis",
        x: 0,
        y: 220,
        w: 160,
        h: 80,
      });
      expect(records(content, "connector").map(([, record]) => record)).toMatchObject([
        { from: { id: seeded.$web }, to: { id: cache }, label: "reads" },
      ]);
      // One step for the seed and one for the agent's change; the retry added nothing.
      expect(cardHistory(f.settingsDirectory, tabId, cardId)).toBe(2);

      // The turn lists what it changed, and Undo turn takes it all back.
      const turn = chat.getByRole("listitem", { name: "Turn finished" });
      await turn.getByText("Added Redis", { exact: true }).waitFor();
      await turn.getByText("Connected Web app to Redis", { exact: true }).waitFor();
      await turn.getByRole("button", { name: "Undo turn", exact: true }).click();
      await turn.getByText("Undone", { exact: true }).waitFor();
      await expect
        .poll(async () => Object.keys(await cardContent(page, tabId, cardId)).sort())
        .toEqual([seeded.$web, seeded.$db].sort());
      await pane(page).getByRole("button", { name: "Redis", exact: true }).waitFor({
        state: "detached",
      });

      await prototypeTurn(page, chat, claude, f, tabId);
    } finally {
      await application.close();
      await rm(f.directory, { recursive: true, force: true });
      await rm(claude.directory, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "undoing an agent's turn keeps what the person changed since, and stale agent edits are refused",
  { tags: ["no-lost-updates"], timeout: 240_000 },
  async () => {
    const claude = await fakeClaude("plan");
    const f = await desktopFixture({ hideInitialPrompts: true, env: claude.env });
    const application = await f.launch();
    try {
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      const tabId = await newCanvas(page, "Shop");
      const [cardId] = await seedCards(page, tabId, [
        { title: "Checkout", x: 0, y: 0, w: 640, h: 400 },
      ]);
      const seeded = await seedContent(page, tabId, cardId, "Seed", [
        { op: "put", id: "$api", value: box(0, 0, "API", "a1") },
        { op: "put", id: "$pay", value: box(400, 0, "Payments", "a2") },
      ]);
      const api = seeded.$api;
      const content = () => cardContent(page, tabId, cardId);
      await openCard(page, "Checkout");
      await setCardChat(page, true);
      const chat = await openChat(application);

      // One agent turn of two edits: add Queue with its connector, then move API.
      await claude.script({
        queue: [
          { call: "read_diagram" },
          {
            call: "edit_diagram",
            arguments: {
              changes: [
                { action: "add", ref: "q", text: "Queue", kind: "queue", near: "@id:API" },
                { action: "connect", from: "@id:API", to: "$q" },
              ],
            },
          },
          {
            call: "edit_diagram",
            arguments: { changes: [{ action: "update", id: "@id:API", x: 40 }] },
          },
          { say: "Added a queue." },
        ],
      });
      await say(chat, "add a queue");
      await agentSaid(chat, "Added a queue.");
      await expect.poll(() => turns(chat, "Turn finished")).toBe(1);
      const queue = (
        JSON.parse((await toolResults(claude))[1].text) as { refs: Record<string, string> }
      ).refs.q;
      expect((await content())[api]).toMatchObject({ x: 40 });
      expect(Object.keys(await content())).toHaveLength(4);

      // Then the person drags API.
      const editor = pane(page);
      const origin = await editorPoint(page, 0, 0);
      const right = await editorPoint(page, 500, 0);
      await drag(
        page,
        await center(page, editor.getByRole("button", { name: "API", exact: true })),
        right.x - origin.x,
        0,
      );
      await expect.poll(async () => (await content())[api].x).not.toBe(40);
      const moved = (await content())[api].x as number;
      expect(moved).toBeGreaterThan(200);

      // Ctrl+Z undoes only the person's drag; the agent's turn stays.
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(async () => (await content())[api].x).toBe(40);
      expect(Object.keys(await content())).toHaveLength(4);
      await page.keyboard.press("ControlOrMeta+Shift+z");
      await expect.poll(async () => (await content())[api].x).toBe(moved);

      // Undo turn removes Queue and its connector and leaves API where the person put it.
      const turn = chat.getByRole("listitem", { name: "Turn finished" });
      await turn.getByRole("button", { name: "Undo turn", exact: true }).click();
      await turn.getByText("Undone", { exact: true }).waitFor();
      await chat.getByText("Kept API where you moved it.", { exact: true }).waitFor();
      const undone = await content();
      expect(Object.keys(undone).sort()).toEqual([api, seeded.$pay].sort());
      expect(undone[api]).toMatchObject({ x: moved, text: "API" });

      // Edits made from the version read before all that: only untouched fields go through.
      await claude.script({
        check: [
          {
            call: "edit_diagram",
            arguments: {
              version: "@version",
              changes: [{ action: "update", id: "@id:Payments", text: "Payments service" }],
            },
          },
          {
            call: "edit_diagram",
            arguments: {
              version: "@version",
              changes: [{ action: "update", id: "@id:API", x: 600 }],
            },
          },
          {
            call: "edit_diagram",
            arguments: {
              version: "@version",
              changes: [{ action: "connect", from: "@id:API", to: queue }],
            },
          },
          { say: "Checked." },
        ],
      });
      await say(chat, "check the old version");
      await agentSaid(chat, "Checked.");
      await expect.poll(() => turns(chat, "Turn finished")).toBe(2);
      const [renamed, clash, gone] = (await toolResults(claude)).slice(-3);
      expect(renamed.isError).toBe(false);
      expect(clash.isError).toBe(true);
      expect(clash.text).toContain(`${api}.x changed since`);
      expect(clash.text).toContain(`it is now ${moved}`);
      expect(gone.isError).toBe(true);
      expect(gone.text).toContain(`There is no record ${queue}`);
      const after = await content();
      expect(Object.keys(after).sort()).toEqual([api, seeded.$pay].sort());
      expect(after[api]).toMatchObject({ x: moved });
      expect(after[seeded.$pay]).toMatchObject({ text: "Payments service" });

      // A turn that moves API, waits while the person moves it, then moves it again; it also
      // adds Temp and removes it again. Undo turn keeps the person's move and still undoes the rest.
      const go = join(claude.directory, "go");
      await claude.script({
        again: [
          { call: "read_diagram" },
          {
            call: "edit_diagram",
            arguments: {
              changes: [
                { action: "update", id: "@id:API", x: 40 },
                { action: "update", id: "@id:Payments service", text: "Billing" },
                { action: "add", text: "Temp", x: 6000, y: 3000 },
              ],
            },
          },
          { say: "Moved API." },
          { waitFor: go },
          { call: "read_diagram" },
          {
            call: "edit_diagram",
            arguments: {
              changes: [
                { action: "update", id: "@id:API", x: 800 },
                { action: "remove", id: "@id:Temp" },
              ],
            },
          },
          { say: "Done again." },
        ],
      });
      await say(chat, "move it again");
      await agentSaid(chat, "Moved API.");
      await expect.poll(async () => (await content())[api].x).toBe(40);
      const shorter = await editorPoint(page, 300, 0);
      await drag(
        page,
        await center(page, editor.getByRole("button", { name: "API", exact: true })),
        shorter.x - origin.x,
        0,
      );
      await expect.poll(async () => (await content())[api].x).not.toBe(40);
      const movedAgain = (await content())[api].x as number;
      expect(movedAgain).not.toBe(moved);
      await writeFile(go, "");
      await agentSaid(chat, "Done again.");
      await expect.poll(() => turns(chat, "Turn finished")).toBe(3);

      // Temp, far from the other boxes, still fits in the picture, scaled down to the limit.
      const far = (await toolResults(claude)).filter((entry) => entry.tool === "read_diagram");
      const seen = JSON.parse(far.at(-1)!.text) as {
        picture: { width: number; height: number; scale: number; left: number; top: number };
        boxes: { text: string; x: number; y: number; w: number; h: number }[];
      };
      const { picture } = seen;
      expect(seen.boxes.map((item) => item.text).sort()).toEqual(["API", "Billing", "Temp"]);
      expect(far.at(-1)!.content).toEqual(["text", "image"]);
      expect(far.at(-1)!.image).toMatchObject({
        mimeType: "image/png",
        png: true,
        width: picture.width,
        height: picture.height,
      });
      // Every box shows, at both ends of the picture, with empty room between them.
      const ink = far.at(-1)!.image!.ink;
      for (const item of seen.boxes) expect(inkedOver(ink, picture, item)).toBe(true);
      expect(inkedCells(ink)).toBeLessThan(ink.length * ink.length * 0.2);
      expect(Math.max(picture.width, picture.height)).toBe(1600);
      expect(picture.scale).toBeLessThan(0.3);
      for (const item of seen.boxes) {
        expect(picture.left).toBeLessThanOrEqual(item.x);
        expect(picture.top).toBeLessThanOrEqual(item.y);
        expect(picture.left + picture.width / picture.scale).toBeGreaterThanOrEqual(
          item.x + item.w,
        );
        expect(picture.top + picture.height / picture.scale).toBeGreaterThanOrEqual(
          item.y + item.h,
        );
      }
      expect((await content())[api]).toMatchObject({ x: 800 });
      const last = chat.getByRole("listitem", { name: "Turn finished" }).last();
      await last.getByRole("button", { name: "Undo turn", exact: true }).click();
      await last.getByText("Undone", { exact: true }).waitFor();
      const restored = await content();
      expect(Object.keys(restored).sort()).toEqual([api, seeded.$pay].sort());
      expect(restored[api]).toMatchObject({ x: movedAgain });
      expect(restored[seeded.$pay]).toMatchObject({ text: "Payments service" });
      await expect
        .poll(() => chat.getByText("Kept API where you moved it.", { exact: true }).count())
        .toBe(2);
    } finally {
      await application.close();
      await rm(f.directory, { recursive: true, force: true });
      await rm(claude.directory, { recursive: true, force: true });
    }
  },
);
