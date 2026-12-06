import { expect } from "vite-plus/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { pane } from "./canvas-fixture.ts";

export type PrototypeViewport = "fit" | "desktop" | "mobile";

export type BridgeReply = { ok: boolean; result?: unknown; error?: string };

export type ChatViewState = {
  exists: boolean;
  visible: boolean;
  bounds: { x: number; y: number; width: number; height: number } | null;
  zoom: number;
};

type InnerLayoutReport = {
  innerWidth: number;
  innerHeight: number;
  root: { width: number; height: number };
  body: { width: number; height: number };
  screens: {
    name: string;
    hidden: boolean;
    width: number;
    height: number;
    offsetWidth: number;
    offsetHeight: number;
  }[];
};

const FIXED_VIEWPORTS: Record<Exclude<PrototypeViewport, "fit">, readonly [number, number]> = {
  desktop: [1280, 800],
  mobile: [390, 844],
};

const COVERING_DIALOG = '[role="dialog"], [role="alertdialog"]';
const POLL = { timeout: 15_000 };

/** Sends a bridge command to the open prototype frame, the way the host drives it. */
export function sendPrototypeCommand(
  page: Page,
  type: string,
  input?: unknown,
  timeoutMs = 10_000,
): Promise<BridgeReply> {
  return page.evaluate(
    ({ type, input, timeoutMs }) => {
      const frame = document.querySelector<HTMLIFrameElement>(
        '[role="tabpanel"]:not([hidden]) iframe.prototype-frame',
      );
      if (!frame?.contentWindow) throw new Error("Prototype iframe is not mounted.");
      const id = crypto.randomUUID();
      return new Promise<BridgeReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          window.removeEventListener("message", listener);
          reject(new Error(`Prototype command ${type} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        const listener = (event: MessageEvent) => {
          if (event.source !== frame.contentWindow || event.data?.id !== id) return;
          clearTimeout(timer);
          window.removeEventListener("message", listener);
          resolve(event.data as BridgeReply);
        };
        window.addEventListener("message", listener);
        frame.contentWindow!.postMessage({ type, id, input }, "*");
      });
    },
    { type, input, timeoutMs },
  );
}

/** Reads the card chat WebContentsView's native Electron visibility, bounds, and zoom. */
export function readChatViewState(application: ElectronApplication): Promise<ChatViewState> {
  return application.evaluate(({ BrowserWindow }) => {
    const workspace = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "scope://app/index.html",
    );
    if (!workspace) return { exists: false, visible: false, bounds: null, zoom: 1 };
    const zoom = workspace.webContents.getZoomFactor();
    const chatView = workspace.contentView.children.find(
      (child) =>
        "webContents" in child &&
        (child as Electron.WebContentsView).webContents?.getURL() === "scope://app/chat.html",
    );
    if (!chatView) return { exists: false, visible: false, bounds: null, zoom };
    return {
      exists: true,
      visible: chatView.getVisible(),
      bounds: chatView.getBounds(),
      zoom,
    };
  });
}

/**
 * Verifies the card chat WebContentsView visibility and native bounds against `.canvas-chat-slot`
 * (scaled by the workspace zoom factor). Catches hidden views and misaligned native bounds.
 */
export async function assertChatViewInvariants(
  application: ElectronApplication,
  page: Page,
  expectedVisible: boolean,
) {
  if (!expectedVisible) {
    await expect
      .poll(async () => {
        const state = await readChatViewState(application);
        return state.exists && state.visible;
      }, POLL)
      .toBe(false);
    return;
  }

  const slot = pane(page).locator(".canvas-chat-slot");
  await expect
    .poll(async () => {
      const covering = await page.locator(COVERING_DIALOG).count();
      if (covering > 0) return { ok: false, reason: "covering-dialog-open" };
      const state = await readChatViewState(application);
      if (!state.exists || !state.visible || !state.bounds)
        return { ok: false, reason: `chat-view-hidden:${state.exists}:${state.visible}` };
      const rect = await slot.boundingBox();
      if (!rect || rect.width < 1 || rect.height < 1)
        return { ok: false, reason: "chat-slot-empty" };
      const expected = {
        x: Math.round(rect.x * state.zoom),
        y: Math.round(rect.y * state.zoom),
        width: Math.round(rect.width * state.zoom),
        height: Math.round(rect.height * state.zoom),
      };
      const delta = Math.max(
        Math.abs(state.bounds.x - expected.x),
        Math.abs(state.bounds.y - expected.y),
        Math.abs(state.bounds.width - expected.width),
        Math.abs(state.bounds.height - expected.height),
      );
      return delta <= 2
        ? { ok: true, reason: "aligned" }
        : { ok: false, reason: `bounds-mismatch`, actual: state.bounds, expected };
    }, POLL)
    .toMatchObject({ ok: true });
}

async function assertFrameSecurity(page: Page) {
  const frame = pane(page).locator("iframe.prototype-frame");
  await expect.poll(() => frame.count()).toBe(1);
  expect(await frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  const policy = (await frame.getAttribute("csp")) ?? "";
  expect(policy).toMatch(/^default-src 'none'/);
  expect(new Set(policy.match(/scope:[^\s;]*/g))).toEqual(new Set(["scope://ui-sdk"]));
}

async function assertOuterGeometry(page: Page, viewport: PrototypeViewport) {
  const editor = pane(page);
  const frame = editor.locator("iframe.prototype-frame");
  const stage = editor.locator(".prototype-stage");

  if (viewport === "fit") {
    await expect
      .poll(async () => {
        const inner = await frame.evaluate((el: HTMLIFrameElement) => ({
          w: el.offsetWidth,
          h: el.offsetHeight,
        }));
        const box = await frame.boundingBox();
        const stageBox = await stage.boundingBox();
        if (!box || !stageBox || inner.w <= 0 || inner.h <= 0 || box.width <= 0 || box.height <= 0)
          return false;
        return (
          Math.abs(box.width - stageBox.width) <= 2 && Math.abs(box.height - stageBox.height) <= 2
        );
      }, POLL)
      .toBe(true);
    return;
  }

  const [expectedW, expectedH] = FIXED_VIEWPORTS[viewport];
  await expect
    .poll(
      () => frame.evaluate((el: HTMLIFrameElement) => [el.offsetWidth, el.offsetHeight] as const),
      POLL,
    )
    .toEqual([expectedW, expectedH]);
  const box = (await frame.boundingBox())!;
  const stageBox = (await stage.boundingBox())!;
  expect(box.width).toBeGreaterThan(0);
  expect(box.height).toBeGreaterThan(0);
  expect(box.width).toBeLessThanOrEqual(expectedW + 0.5);
  expect(box.width / box.height).toBeCloseTo(expectedW / expectedH, 2);
  const offCenter = box.x + box.width / 2 - (stageBox.x + stageBox.width / 2);
  expect(Math.abs(offCenter)).toBeLessThan(2);
}

async function readInnerLayout(page: Page): Promise<InnerLayoutReport> {
  return pane(page)
    .frameLocator("iframe.prototype-frame")
    .locator(":root")
    .evaluate(() => {
      const rootRect = document.documentElement.getBoundingClientRect();
      const bodyRect = document.body?.getBoundingClientRect() ?? { width: 0, height: 0 };
      const screens = [...document.querySelectorAll<HTMLElement>("[data-prototype-screen]")].map(
        (el) => {
          const rect = el.getBoundingClientRect();
          return {
            name: el.dataset.prototypeScreen ?? "",
            hidden: Boolean(el.hidden),
            width: rect.width,
            height: rect.height,
            offsetWidth: el.offsetWidth,
            offsetHeight: el.offsetHeight,
          };
        },
      );
      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        root: { width: rootRect.width, height: rootRect.height },
        body: { width: bodyRect.width, height: bodyRect.height },
        screens,
      };
    });
}

const hasSize = (box: { width: number; height: number }) => box.width > 0 && box.height > 0;

function activeScreenReady(
  screens: InnerLayoutReport["screens"],
  expectedScreen?: string,
): string | null {
  const visible = screens.filter((screen) => !screen.hidden);
  if (visible.length !== 1) return `visible-screen-count:${visible.length}`;
  const active = visible[0]!;
  if (expectedScreen && active.name !== expectedScreen)
    return `active-screen:${active.name}!=${expectedScreen}`;
  if (!hasSize(active) || active.offsetWidth <= 0 || active.offsetHeight <= 0)
    return `active-screen-unlaid-out:${active.width}x${active.height}`;
  const leaked = screens.some((screen) => screen.hidden && (screen.width > 0 || screen.height > 0));
  return leaked ? "hidden-screen-has-box" : null;
}

function innerLayoutReady(
  report: InnerLayoutReport,
  hasScreens: boolean,
  expectedScreen?: string,
): string | null {
  if (report.innerWidth <= 0 || report.innerHeight <= 0)
    return `inner-viewport-zero:${report.innerWidth}x${report.innerHeight}`;
  if (!hasSize(report.root)) return `root-rect-zero:${report.root.width}x${report.root.height}`;
  if (!hasScreens) return report.screens.length === 0 ? null : "unexpected-screens";
  if (!hasSize(report.body)) return `body-rect-zero:${report.body.width}x${report.body.height}`;
  return activeScreenReady(report.screens, expectedScreen);
}

/**
 * Verifies the prototype iframe's security attributes, outer geometry, and inner rendered layout.
 * Directly catches Electron `0x0` unlaid-out `srcDoc` regressions even when DOM text is present.
 */
export async function assertPrototypeFrameInvariants(
  page: Page,
  options: {
    viewport: PrototypeViewport;
    hasScreens: boolean;
    activeScreen?: string;
  },
) {
  await assertFrameSecurity(page);
  await assertOuterGeometry(page, options.viewport);
  await expect
    .poll(async () => {
      try {
        const report = await readInnerLayout(page);
        return innerLayoutReady(report, options.hasScreens, options.activeScreen) ?? "ok";
      } catch {
        return "frame-reloading";
      }
    }, POLL)
    .toBe("ok");
  if (!options.hasScreens)
    await pane(page).getByText("This prototype has no screens yet.").waitFor();
}

async function badgeMatchesCount(
  errorButton: ReturnType<Page["locator"]>,
  count: number,
): Promise<string> {
  const badgeCount = await errorButton.count();
  if (count === 0) return badgeCount === 0 ? "ok" : `badge-stale:${badgeCount}`;
  if (badgeCount !== 1) return `badge-missing:${count}`;
  const expectedText = `${count} ${count === 1 ? "error" : "errors"}`;
  const actualText = ((await errorButton.textContent()) ?? "").trim();
  return actualText === expectedText ? "ok" : `badge-text:${actualText}!=${expectedText}`;
}

async function errorBadgeStatus(
  page: Page,
  errorButton: ReturnType<Page["locator"]>,
  expectedErrorCount?: number,
): Promise<string> {
  const reply = await sendPrototypeCommand(page, "prototype:errors").catch(() => null);
  if (!reply?.ok || !Array.isArray(reply.result)) return "bridge-not-ready";
  const count = reply.result.length;
  if (expectedErrorCount !== undefined && count !== expectedErrorCount)
    return `runtime-errors:${count}!=${expectedErrorCount}`;
  return badgeMatchesCount(errorButton, count);
}

/**
 * Verifies toolbar controls (viewport, screen selector, reload) and error indicator match the
 * live prototype state and runtime error count.
 */
export async function assertToolbarInvariants(
  page: Page,
  options: {
    viewport: PrototypeViewport;
    screenCount: number;
    activeScreen?: string;
    toolbarErrorsCleared: boolean;
    expectedErrorCount?: number;
  },
) {
  const editor = pane(page);
  const tools = editor.getByRole("toolbar", { name: "Card" });
  await tools.getByRole("button", { name: "Reload" }).waitFor();
  await expect
    .poll(() => tools.getByLabel("Viewport", { exact: true }).inputValue())
    .toBe(options.viewport);
  await expect
    .poll(() => editor.locator(".prototype-stage").getAttribute("data-viewport"))
    .toBe(options.viewport);

  const screenSelect = tools.getByLabel("Screen", { exact: true });
  if (options.screenCount <= 1) {
    await expect.poll(() => screenSelect.count()).toBe(0);
  } else {
    await expect.poll(() => screenSelect.count()).toBe(1);
    if (options.activeScreen)
      await expect.poll(() => screenSelect.inputValue()).toBe(options.activeScreen);
  }

  const errorButton = tools.locator(".prototype-error-button");
  if (options.toolbarErrorsCleared || options.screenCount === 0) {
    await expect.poll(() => errorButton.count()).toBe(0);
    return;
  }

  await expect
    .poll(() => errorBadgeStatus(page, errorButton, options.expectedErrorCount), POLL)
    .toBe("ok");
}
