import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { CardContent } from "../plugins/canvas/contract.ts";
import type { DrawnCard } from "../plugins/canvas/chat/card-image.ts";
import type { FrameReply, FrameRun, FrameRunResult } from "../plugins/canvas/cards/types.ts";
import { findCardView } from "../plugins/canvas/cards/views.ts";
import "./style.css";
import "./card-image.css";

// Main loads this page in a hidden offscreen window with no preload, calls drawCard or runFrame
// through executeJavaScript and captures the window. The page can reach nothing in Scope.
const root = createRoot(document.getElementById("root")!);
const layer = () => document.querySelector<HTMLElement>(".card-image-layer")!;
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const READY_WAIT = 10_000;
const COMMAND_WAIT = 20_000;
const MESSAGE_LIMIT = 100;

/** The value of `promise`, or `fallback` when it takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number, fallback: T) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms))),
  ]).finally(() => clearTimeout(timer));
}

/** Removes the running frame, so its scripts stop and a picture shows only what it draws. */
function clearFrame() {
  document.querySelector(".card-image-frame")?.remove();
}

/** A frame's answer, keeping only the fields of a reply. */
function reply(data: Record<string, unknown>): FrameReply {
  return data.ok === true
    ? { ok: true, result: data.result }
    : {
        ok: false,
        error: typeof data.error === "string" ? data.error : "The frame refused the command.",
      };
}

/**
 * Loads a document in a sandboxed frame at the page's corner, waits until it has loaded and
 * says it is ready, then sends the commands in turn. The frame stays until the next call.
 */
async function runFrame(run: FrameRun): Promise<Omit<FrameRunResult, "png">> {
  clearFrame();
  flushSync(() => root.render(null));
  const element = document.createElement("iframe");
  element.className = "card-image-frame";
  element.setAttribute("sandbox", run.sandbox);
  element.setAttribute("csp", run.policy);
  element.style.width = `${run.width}px`;
  element.style.height = `${run.height}px`;
  const messages: Record<string, unknown>[] = [];
  const waiting = new Map<string, (reply: FrameReply) => void>();
  let said: () => void = () => {};
  const ready = new Promise<void>((resolve) => (said = resolve));
  const listener = (event: MessageEvent) => {
    if (event.source !== element.contentWindow) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return;
    if (data.channel !== run.channel) return;
    const answers = typeof data.id === "string" ? waiting.get(data.id) : undefined;
    if (answers && typeof data.ok === "boolean") return answers(reply(data));
    if (data.type === run.ready) return said();
    if (messages.length < MESSAGE_LIMIT) messages.push(data);
  };
  window.addEventListener("message", listener);
  try {
    // Scripts in the document run before its load event, so commands see what they rendered.
    const loaded = new Promise((resolve) => element.addEventListener("load", resolve));
    element.srcdoc = run.html;
    document.body.append(element);
    const started = await within(
      Promise.all([ready, loaded]).then(() => true),
      READY_WAIT,
      false,
    );
    const replies: FrameReply[] = [];
    for (const command of started ? run.commands : []) {
      const id = crypto.randomUUID();
      const answered = new Promise<FrameReply>((resolve) => waiting.set(id, resolve));
      element.contentWindow?.postMessage(
        { type: command.type, id, input: command.input, channel: run.channel },
        "*",
      );
      replies.push(
        await within(answered, COMMAND_WAIT, {
          ok: false,
          error: `The frame did not answer ${command.type} in time.`,
        }),
      );
      waiting.delete(id);
    }
    await frame();
    await frame();
    return { ready: started, replies, messages };
  } finally {
    window.removeEventListener("message", listener);
  }
}

async function drawCard(
  type: string,
  content: CardContent,
  side: number,
  margin: number,
): Promise<DrawnCard | null> {
  const image = findCardView(type)?.Image;
  if (!image) return null;
  clearFrame();
  flushSync(() =>
    root.render(
      <div className="card-image-layer">
        <image.Layer content={content} />
      </div>,
    ),
  );
  await document.fonts.ready;
  // Drawn at scale 1 from the page's corner, so element edges are card coordinates.
  layer().style.transform = "none";
  const rects = [...layer().querySelectorAll(image.parts)]
    .map((element) => element.getBoundingClientRect())
    .filter((rect) => rect.width > 0 || rect.height > 0);
  if (!rects.length) return null;
  const left = Math.min(...rects.map((rect) => rect.left));
  const top = Math.min(...rects.map((rect) => rect.top));
  const w = Math.max(...rects.map((rect) => rect.right)) - left;
  const h = Math.max(...rects.map((rect) => rect.bottom)) - top;
  const scale = Math.min(1, (side - 2 * margin) / Math.max(w, h, 1));
  const edge = margin / scale;
  layer().style.transform = `scale(${scale}) translate(${edge - left}px, ${edge - top}px)`;
  await frame();
  await frame();
  return {
    width: Math.min(side, Math.ceil(w * scale + 2 * margin)),
    height: Math.min(side, Math.ceil(h * scale + 2 * margin)),
    scale,
    left: left - edge,
    top: top - edge,
  };
}

Object.assign(window, { drawCard, runFrame, clearFrame });
