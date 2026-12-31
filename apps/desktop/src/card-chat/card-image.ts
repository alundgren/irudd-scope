import { BrowserWindow } from "electron";
import type { FrameRun, FrameRunResult } from "../canvas-records/card-types.ts";
import type { CardContent } from "../canvas-records/contract.ts";
import { CARD_IMAGE_PARTITION } from "../renderer-content.ts";

const PAGE = "scope://app/card-image.html";
/** The longest side of a picture, in pixels. Larger cards are scaled down to fit. */
export const IMAGE_SIDE = 1600;
const MARGIN = 24;
const WAIT = 15_000;
/** A frame run waits for its document and for each command, so it gets longer. */
const RUN_WAIT = 60_000;
/** The hidden window stays this long after the last picture, so a chat's reads reuse it. */
const IDLE = 5 * 60_000;

/** What the image page reports after drawing a card. `left` and `top` are card coordinates. */
export type DrawnCard = { width: number; height: number; scale: number; left: number; top: number };

/** A picture of a whole card as base64 PNG, with how its pixels map to card coordinates. */
export type CardImage = DrawnCard & { png: string };

async function shoot(devtools: Electron.Debugger, width: number, height: number, scale = 1) {
  const shot = (await devtools.sendCommand("Page.captureScreenshot", {
    format: "png",
    clip: { x: 0, y: 0, width, height, scale },
    captureBeyondViewport: true,
  })) as { data?: string };
  return shot.data;
}

/**
 * Draws cards as the editor shows them, and runs documents in sandboxed frames, in one hidden
 * offscreen window that loads Scope's image page with no preload. It captures them as PNG
 * through the window's DevTools protocol. Calls take turns in that window.
 */
export function cardImages() {
  let window: BrowserWindow | undefined;
  let loaded: Promise<unknown> | undefined;
  let appliedZoom: number | undefined;
  let viewport: { width: number; height: number } | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;

  function drop() {
    clearTimeout(idle);
    if (window && !window.isDestroyed()) window.destroy();
    window = undefined;
    loaded = undefined;
    appliedZoom = undefined;
    viewport = undefined;
  }

  function open() {
    if (window && !window.isDestroyed() && loaded) return { window, loaded };
    const created = new BrowserWindow({
      show: false,
      width: IMAGE_SIDE,
      height: IMAGE_SIDE,
      frame: false,
      skipTaskbar: true,
      webPreferences: {
        partition: CARD_IMAGE_PARTITION,
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        backgroundThrottling: false,
      },
    });
    const contents = created.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-frame-navigate", (event) => {
      // A frame run's document is its srcdoc; links inside it go nowhere.
      if (event.url !== PAGE && (event.isMainFrame || event.url !== "about:srcdoc"))
        event.preventDefault();
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("render-process-gone", () => {
      if (window === created) drop();
    });
    window = created;
    loaded = contents.loadURL(PAGE);
    return { window: created, loaded };
  }

  /** The loaded window and its DevTools connection, at a fixed page size, zoom and density. */
  async function ready(width = IMAGE_SIDE, height = IMAGE_SIDE, zoom = 1) {
    const { window, loaded } = open();
    await loaded;
    const devtools = window.webContents.debugger;
    if (!devtools.isAttached()) {
      devtools.attach("1.3");
      viewport = undefined;
    }
    if (appliedZoom !== zoom) {
      window.webContents.setZoomFactor(zoom);
      appliedZoom = zoom;
    }
    if (!viewport || viewport.width !== width || viewport.height !== height) {
      // The window manager can shrink a hidden window to the screen, and a high-density
      // display doubles its pixels; a fixed page size and density keep pictures predictable.
      // High-resolution captures use page zoom instead of deviceScaleFactor override because
      // Chromium's offscreen OOPIF compositor mis-sizes sandboxed iframes under emulated DPR.
      await devtools.sendCommand("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      viewport = { width, height };
    }
    return { window, devtools };
  }

  async function capture(type: string, content: CardContent): Promise<CardImage | null> {
    const { window, devtools } = await ready(IMAGE_SIDE, IMAGE_SIDE, 1);
    // JSON is a valid JavaScript expression, so the card's text cannot become code here.
    const drawn = (await window.webContents.executeJavaScript(
      `drawCard(${JSON.stringify(type)}, ${JSON.stringify(content)}, ${IMAGE_SIDE}, ${MARGIN})`,
    )) as DrawnCard | null;
    if (!drawn) return null;
    const png = await shoot(devtools, drawn.width, drawn.height);
    return png ? { ...drawn, png } : null;
  }

  async function runFrame(run: FrameRun): Promise<FrameRunResult> {
    const targetScale = run.scale ?? 1;
    const zoom = Math.max(1, targetScale);
    const clipWidth = Math.round(run.width * zoom);
    const clipHeight = Math.round(run.height * zoom);
    const { window, devtools } = await ready(
      Math.max(IMAGE_SIDE, clipWidth),
      Math.max(IMAGE_SIDE, clipHeight),
      zoom,
    );
    const contents = window.webContents;
    // The document and commands travel as JSON, which cannot become code in the page.
    const ran = (await contents.executeJavaScript(`runFrame(${JSON.stringify(run)})`)) as Omit<
      FrameRunResult,
      "png"
    >;
    try {
      const png =
        run.picture && ran.ready
          ? await shoot(devtools, clipWidth, clipHeight, targetScale / zoom)
          : undefined;
      return png ? { ...ran, png } : ran;
    } finally {
      await contents.executeJavaScript("clearFrame()");
    }
  }

  /** Runs `work` after the calls before it, in the window, and replaces a stuck window. */
  function turn<T>(work: () => Promise<T>, limit: number, slow: string): Promise<T> {
    const next = queue.then(async () => {
      clearTimeout(idle);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(slow)), limit);
          }),
        ]);
      } catch (error) {
        // A stuck or broken page is replaced on the next call.
        drop();
        throw error;
      } finally {
        clearTimeout(timer);
        if (window) idle = setTimeout(drop, IDLE);
      }
    });
    queue = next.catch(() => undefined);
    return next;
  }

  return {
    /** A picture of the card's content, or null when it has nothing to draw or drawing failed. */
    draw(type: string, content: CardContent): Promise<CardImage | null> {
      if (closed) return Promise.resolve(null);
      return turn(() => capture(type, content), WAIT, "Drawing the card took too long.").catch(
        () => null,
      );
    },
    /** Runs a document in a sandboxed frame; fails when the window cannot run it in time. */
    run(run: FrameRun): Promise<FrameRunResult> {
      if (closed) return Promise.reject(new Error("Scope is closing."));
      return turn(() => runFrame(run), RUN_WAIT, "The frame took too long to run.");
    },
    close() {
      closed = true;
      drop();
    },
  };
}

export type CardImages = ReturnType<typeof cardImages>;
