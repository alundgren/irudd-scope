import { expect } from "vite-plus/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { pane } from "./canvas-fixture.ts";

// These checks cover what DOM text cannot show: whether Chromium laid the sandboxed frame out,
// and whether the native chat view in main is where the workspace page says the panel goes.

// A locator that waits for a frame being replaced would outlast the poll around it.
const BRIEF = { timeout: 1_000 };

export type Reply = { ok: boolean; result?: unknown; error?: string };

/** Sends a bridge command to the open prototype's frame, the way the host drives it. */
export function command(
  page: Page,
  type: string,
  input?: unknown,
  options?: { channel?: string | null },
) {
  return page.evaluate(
    ({ type, input, override }) => {
      const frame = document.querySelector<HTMLIFrameElement>(
        '[role="tabpanel"]:not([hidden]) iframe.prototype-frame',
      )!;
      const detected = /<meta name="scope-channel" content="([^"]+)"/.exec(frame.srcdoc)?.[1];
      const channel = override === undefined ? detected : override;
      const id = crypto.randomUUID();
      return new Promise<Reply>((resolve) => {
        const listener = (event: MessageEvent) => {
          if (event.source !== frame.contentWindow || event.data?.id !== id) return;
          if (detected && event.data?.channel !== detected) return;
          window.removeEventListener("message", listener);
          resolve(event.data);
        };
        window.addEventListener("message", listener);
        frame.contentWindow!.postMessage(
          channel ? { type, id, input, channel } : { type, id, input },
          "*",
        );
      });
    },
    { type, input, override: options?.channel },
  );
}

/** What is wrong with the prototype frame, or null. The frame must be laid out, not just present. */
async function frameProblem(page: Page): Promise<string | null> {
  const frame = pane(page).locator("iframe.prototype-frame");
  if ((await frame.getAttribute("sandbox", BRIEF)) !== "allow-scripts allow-forms")
    return "sandbox";
  // The scope scheme serves any host to any frame, so the frame's policy is what keeps it to
  // the bundle: every scope source it names is scope://ui-sdk.
  const policy = (await frame.getAttribute("csp", BRIEF)) ?? "";
  const sources = new Set(policy.match(/scope:[^\s;]*/g));
  if (
    !policy.startsWith("default-src 'none'") ||
    sources.size !== 1 ||
    !sources.has("scope://ui-sdk")
  )
    return `csp ${policy}`;
  const box = await frame.boundingBox(BRIEF);
  if (!box || box.width < 1 || box.height < 1) return "frame has no box";
  const inner = await pane(page)
    .frameLocator("iframe.prototype-frame")
    .locator(":root")
    .evaluate(
      () => ({
        width: window.innerWidth,
        height: window.innerHeight,
        screens: [...document.querySelectorAll<HTMLElement>("[data-prototype-screen]")].map(
          (element) => ({
            name: element.dataset.prototypeScreen,
            hidden: element.hidden,
            width: element.offsetWidth,
            height: element.offsetHeight,
          }),
        ),
      }),
      undefined,
      BRIEF,
    );
  if (inner.width < 1 || inner.height < 1) return `document is ${inner.width}x${inner.height}`;
  if (!inner.screens.length) return null;
  const showing = inner.screens.filter((screen) => !screen.hidden);
  if (showing.length !== 1) return `${showing.length} screens showing`;
  if (showing[0].width < 1 || showing[0].height < 1) return `screen ${showing[0].name} has no box`;
  // The host's menu and the frame are separate processes that must agree on the screen.
  const menu = pane(page).getByLabel("Screen", { exact: true });
  if (await menu.count()) {
    const selected = await menu.getAttribute("data-value", BRIEF);
    if (selected !== showing[0].name)
      return `menu says ${selected}, frame shows ${showing[0].name}`;
  }
  return null;
}

/**
 * What is wrong with the native chat view, or null. It must be visible exactly when the page
 * keeps room for it with no dialog over it, and then sit on that room.
 */
async function chatProblem(application: ElectronApplication, page: Page, room: boolean) {
  const view = await application.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(
      (entry) => entry.webContents.getURL() === "scope://app/index.html",
    )!;
    const child = window.contentView.children.find(
      (entry) =>
        (entry as Electron.WebContentsView).webContents?.getURL() === "scope://app/chat.html",
    );
    return {
      visible: child?.getVisible() ?? false,
      bounds: child?.getBounds(),
      zoom: window.webContents.getZoomFactor(),
    };
  });
  if (view.visible !== room) return `chat view visible is ${view.visible}, room is ${room}`;
  if (!room) return null;
  const slot = (await pane(page).locator(".canvas-chat-slot").boundingBox(BRIEF))!;
  const off = (["x", "y", "width", "height"] as const).filter(
    (side) => Math.abs(view.bounds![side] - slot[side] * view.zoom) > 2,
  );
  return off.length ? `chat view is off its room on ${off.join(", ")}` : null;
}

/**
 * Waits until what is on screen is consistent, and returns what that is. Call it after every
 * step that could move, rebuild or cover the frame or the chat panel, and compare the answer
 * with what the step should leave showing.
 */
export async function showing(application: ElectronApplication, page: Page) {
  let seen = { frame: false, chat: false };
  await expect
    .poll(
      async () => {
        try {
          const frame = (await pane(page).locator("iframe.prototype-frame").count()) === 1;
          const room = pane(page).locator(".canvas-chat-slot");
          const slot = (await room.count()) ? await room.boundingBox(BRIEF) : null;
          const covered = (await page.locator('[role="dialog"], [role="alertdialog"]').count()) > 0;
          const chat = Boolean(slot && slot.width >= 1 && slot.height >= 1) && !covered;
          seen = { frame, chat };
          return (
            (frame ? await frameProblem(page) : null) ??
            (await chatProblem(application, page, chat))
          );
        } catch (error) {
          // The frame is replaced while it rebuilds.
          return error instanceof Error ? error.message : "changing";
        }
      },
      { timeout: 15_000 },
    )
    .toBeNull();
  return seen;
}

export type ChatStep =
  | { say: string }
  | { call: string; input?: Record<string, unknown> }
  | { wait: string };
export type ChatAnswer = { tool: string; ok: boolean; text: string; png?: string };
type Scripted = {
  turns: Record<string, ChatStep[]>;
  tools: string[];
  answers: ChatAnswer[];
  release: (name: string) => void;
};
type Main = { scopeScriptedChat: Scripted };

/** Tells the scripted agent in main which steps answer each message. */
export const scriptChat = (application: ElectronApplication, turns: Record<string, ChatStep[]>) =>
  application.evaluate((_electron, turns) => {
    (globalThis as unknown as Main).scopeScriptedChat.turns = turns;
  }, turns);

/** Releases a scripted agent turn paused at `{ wait: name }`. */
export const releaseChatWait = (application: ElectronApplication, name: string) =>
  application.evaluate((_electron, waitName) => {
    (globalThis as unknown as Main).scopeScriptedChat.release(waitName);
  }, name);

/** The tools the agent was offered and every tool answer it has received. */
export const chatSeen = (application: ElectronApplication) =>
  application.evaluate(() => {
    const { tools, answers } = (globalThis as unknown as Main).scopeScriptedChat;
    return { tools, answers };
  });

/** Sends a message in the card's chat panel and waits for the turn it starts to end. */
export async function chatTurn(chat: Page, message: string) {
  const turns = chat.locator(".chat-turn");
  const before = await turns.count();
  const field = chat.getByLabel("Message", { exact: true });
  // Main drops the chat's card while a dialog covers the panel and sets it again a moment after
  // the dialog closes. A message sent in between fails with "Open a card to chat about it."
  await expect
    .poll(() => chat.evaluate(async () => (await window.scopeChat.state()).target !== null))
    .toBe(true);
  await expect.poll(() => field.isEnabled()).toBe(true);
  await field.fill(message);
  await field.press("Enter");
  await expect.poll(() => turns.count(), { timeout: 30_000 }).toBe(before + 1);
  return turns.last();
}

/** The width and height in a PNG's header. */
export function pngSize(base64: string) {
  const bytes = Buffer.from(base64, "base64");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
