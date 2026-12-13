// Helpers for prototype pages, imported as @scope/prototype through the page's import map, and
// the bridge the host uses to inspect and drive a prototype in its sandboxed
// frame. The host sends { type, id, input } with one of the command types
// below; the frame answers { type: "prototype:result", id, ok, result | error }.
// The frame also posts { type: "prototype:ready" } once it listens for commands,
// { type: "prototype:error", message } for uncaught errors and
// { type: "prototype:navigate", screen } when a screen changes.
import { bindDrag } from "@ui-sdk/core";
import { createAgent, registerTools, type AgentAction } from "@ui-sdk/web/agent";
import {
  ensureFrameWebMcpRegistry,
  getActiveCauseId,
  runWithCauseId,
} from "../../../../../capabilities/webmcp.ts";
import { boundDriveResultValue } from "../../../../../capabilities/webmcp-contract.ts";

const errorLimit = 50;
const errors: string[] = [];
const channel =
  document.querySelector<HTMLMetaElement>('meta[name="scope-channel"]')?.content || undefined;
const isPreview =
  document.querySelector<HTMLMetaElement>('meta[name="scope-preview"]')?.content === "1";

// Created on import so it also hears elements upgraded before the page renders.
export const agent = createAgent();
const webmcp = ensureFrameWebMcpRegistry();

let activeDriveId: string | null = null;
const activeDrives = new Map<string, AbortController>();
const pendingDriveConfirms = new Map<string, (allowed: boolean) => void>();

function post(message: Record<string, unknown>) {
  if (window.parent !== window)
    window.parent.postMessage(channel ? { ...message, channel } : message, "*");
}

function requestHostConfirm(step: AgentAction, signal: AbortSignal): Promise<boolean> {
  if (isPreview || !channel || window.parent === window || signal.aborted) {
    return Promise.resolve(false);
  }
  const id = crypto.randomUUID();
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (allowed: boolean) => {
      if (settled) return;
      settled = true;
      pendingDriveConfirms.delete(id);
      signal.removeEventListener("abort", onAbort);
      resolve(allowed);
    };
    const onAbort = () => {
      post({ type: "scope:drive-confirm-cancel", id });
      finish(false);
    };
    pendingDriveConfirms.set(id, finish);
    signal.addEventListener("abort", onAbort, { once: true });
    post({
      type: "scope:drive-confirm",
      id,
      driveId: activeDriveId,
      causeId: getActiveCauseId(),
      confirm: step.confirm ?? "",
      ref: step.ref,
      component: step.component,
      ...(step.label ? { label: step.label } : {}),
      action: step.action,
    });
  });
}

webmcp.withUiSdkRegistration(() => {
  registerTools(agent, {
    allow: (step, { signal }) => (step.confirm ? requestHostConfirm(step, signal) : true),
  });
});

function reportWebMcpTools() {
  if (isPreview || !channel || window.parent === window) return;
  const { uiTools, appTools } = webmcp.snapshot();
  post({ type: "scope:webmcp-tools", uiTools, appTools });
}

webmcp.onChange(() => {
  reportWebMcpTools();
});

function report(message: string) {
  errors.push(message);
  if (errors.length > errorLimit) errors.shift();
  post({ type: "prototype:error", message });
}

function messageOf(value: unknown) {
  return value instanceof Error ? value.message : String(value);
}

window.addEventListener("error", (event) => report(event.message || messageOf(event.error)));
window.addEventListener("unhandledrejection", (event) => report(messageOf(event.reason)));
// A script whose module or one of its imports fails to load fires error at its element, not
// the window, so only a capture listener hears it.
window.addEventListener(
  "error",
  (event) => {
    const script = event.target;
    if (!(script instanceof HTMLScriptElement)) return;
    const name = script.dataset.record;
    report(name ? `The script ${name} could not load.` : `Could not load ${script.src}.`);
  },
  true,
);

/** Shows the `[data-prototype-screen]` element with this name and hides the others. */
export function navigate(screen: string) {
  for (const element of document.querySelectorAll<HTMLElement>("[data-prototype-screen]"))
    element.hidden = element.dataset.prototypeScreen !== screen;
  window.dispatchEvent(new CustomEvent("prototype:navigate", { detail: { screen } }));
  post({ type: "prototype:navigate", screen });
}

/** Reads the JSON in `<script type="application/json" data-prototype-data="name">`. */
export function getData<T>(name: string): T | undefined {
  const element = document.querySelector(
    `script[type="application/json"][data-prototype-data="${CSS.escape(name)}"]`,
  );
  return element?.textContent ? (JSON.parse(element.textContent) as T) : undefined;
}

/**
 * Calls `handler` for `eventName` events from elements inside `root` that match `selector`,
 * including elements rendered later. It listens in the capture phase, so it also hears events
 * that do not bubble, such as ui-sdk's `valuechange`, `checkedchange` and `openchange`.
 * Returns a function that stops listening.
 */
export function on<E extends Event = CustomEvent>(
  root: Document | Element,
  eventName: string,
  selector: string,
  handler: (event: E, element: Element) => void,
) {
  const listener = (event: Event) => {
    const element = event.target instanceof Element ? event.target.closest(selector) : null;
    if (element && root.contains(element)) handler(event as E, element);
  };
  root.addEventListener(eventName, listener, true);
  return () => root.removeEventListener(eventName, listener, true);
}

/** A small value holder that tells subscribers when it changes. */
export function createStore<T>(initial: T) {
  let value = initial;
  const listeners = new Set<(value: T) => void>();
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of listeners) listener(value);
    },
    subscribe(listener: (value: T) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

type ActInput = Parameters<typeof agent.act>[0];
type QueryInput = Parameters<typeof agent.query>[0];

const settleLimit = 2_000;
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

/**
 * Waits until the page has drawn what its fonts and last changes give it, such as an opened
 * dialog or a new tab panel. A font that never loads only shortens the wait.
 */
async function settle() {
  await Promise.race([
    (async () => {
      await document.fonts.ready;
      await frame();
      await frame();
    })(),
    new Promise((resolve) => setTimeout(resolve, settleLimit)),
  ]);
}

// The bridge passes input through unchecked; the agent rejects malformed steps itself.
const commands = new Map<string, (input: unknown) => unknown>([
  ["prototype:settle", settle],
  ["prototype:snapshot", () => agent.snapshot()],
  [
    "prototype:act",
    async (input) => {
      const result = await agent.act(input as ActInput);
      await settle();
      return result;
    },
  ],
  ["prototype:query", (input) => agent.query((input ?? {}) as QueryInput)],
  ["prototype:errors", () => [...errors]],
  ["prototype:screen", (input) => navigate(String(input))],
]);

window.addEventListener("message", async (event) => {
  if (event.source !== window.parent || window.parent === window) return;
  const raw = (event.data ?? {}) as Record<string, unknown>;
  const { type, id, input, channel: incoming } = raw;
  if (!channel || incoming !== channel) return;

  if (type === "scope:drive-confirm-result" && typeof id === "string") {
    // Reject synthetic MessageEvents dispatched by app JS inside the same frame.
    if (!event.isTrusted) return;
    const resolve = pendingDriveConfirms.get(id);
    if (resolve) resolve(Boolean(raw.allow));
    return;
  }

  if (type === "scope:drive-abort" && typeof raw.driveId === "string") {
    const controller = activeDrives.get(raw.driveId);
    if (controller) controller.abort();
    return;
  }

  if (
    type === "scope:drive-run" &&
    typeof raw.driveId === "string" &&
    typeof raw.action === "string" &&
    typeof raw.causeId === "string"
  ) {
    const driveId = raw.driveId;
    const causeId = raw.causeId;
    const action = raw.action;
    const controller = new AbortController();
    activeDrives.set(driveId, controller);
    const previousDriveId = activeDriveId;
    activeDriveId = driveId;
    try {
      const value = await runWithCauseId(causeId, async () => {
        if (action === "snapshot") {
          return await webmcp.executeUiTool("snapshot", {}, { signal: controller.signal });
        }
        if (action === "query") {
          const queryInput =
            raw.query && typeof raw.query === "object" && !Array.isArray(raw.query)
              ? (raw.query as Record<string, unknown>)
              : {};
          return await webmcp.executeUiTool("query", queryInput, { signal: controller.signal });
        }
        if (action === "act") {
          const steps = Array.isArray(raw.steps) ? raw.steps : [];
          const res = await webmcp.executeUiTool("act", { steps }, { signal: controller.signal });
          await settle();
          return res;
        }
        if (action === "navigate") {
          const screen = typeof raw.screen === "string" ? raw.screen : "";
          navigate(screen);
          await settle();
          return { screen };
        }
        if (action === "call_tool") {
          const toolName = typeof raw.tool === "string" ? raw.tool : "";
          const toolArgs =
            raw.args && typeof raw.args === "object" && !Array.isArray(raw.args)
              ? (raw.args as Record<string, unknown>)
              : {};
          const res = await webmcp.executeAppTool(toolName, toolArgs, {
            signal: controller.signal,
          });
          await settle();
          return res;
        }
        throw new Error(`Unknown live drive action: ${action}`);
      });
      const result = boundDriveResultValue(value ?? null);
      post({ type: "scope:drive-result", driveId, ok: true, result });
    } catch (error) {
      post({ type: "scope:drive-result", driveId, ok: false, error: messageOf(error) });
    } finally {
      activeDrives.delete(driveId);
      if (activeDriveId === driveId) activeDriveId = previousDriveId;
    }
    return;
  }

  const command = typeof type === "string" ? commands.get(type) : undefined;
  if (!command) return;
  try {
    // The round trip drops values postMessage cannot clone, such as elements.
    const result = JSON.parse(JSON.stringify((await command(input)) ?? null)) as unknown;
    post({ type: "prototype:result", id, ok: true, result });
  } catch (error) {
    post({ type: "prototype:result", id, ok: false, error: messageOf(error) });
  }
});

const SPACE_INTERACTIVE =
  'button, a[href], input, textarea, select, summary, [contenteditable], [role="button"], [role="checkbox"], [role="switch"], [role="radio"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="tab"], [role="combobox"], [role="listbox"], [role="slider"], [role="spinbutton"], [role="textbox"], [role="searchbox"]';

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

function takesSpace(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest(SPACE_INTERACTIVE) !== null;
}

const CAMERA_ZOOM_KEYS = new Set(["+", "=", "-", "_", "0"]);

function isCameraZoomShortcut(event: KeyboardEvent): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !isTypingTarget(event.target) &&
    CAMERA_ZOOM_KEYS.has(event.key)
  );
}

function isSpaceKey(event: KeyboardEvent): boolean {
  return event.key === " " || event.code === "Space";
}

function isArmSpaceShortcut(event: KeyboardEvent): boolean {
  return (
    isSpaceKey(event) &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !takesSpace(event.target)
  );
}

const cameraBridge =
  document.querySelector<HTMLMetaElement>('meta[name="scope-camera"]')?.content === "1";

if (cameraBridge) {
  let spaceArmed = false;
  let stopMiddlePan: (() => void) | null = null;

  const releaseCamera = () => {
    if (spaceArmed) {
      spaceArmed = false;
      post({ type: "prototype:camera", kind: "arm", armed: false });
    }
    if (stopMiddlePan) {
      const stop = stopMiddlePan;
      stopMiddlePan = null;
      stop();
      post({ type: "prototype:camera", kind: "pan-end" });
    }
  };

  window.addEventListener(
    "wheel",
    (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      post({
        type: "prototype:camera",
        kind: "wheel",
        deltaY: event.deltaY,
        x: event.clientX,
        y: event.clientY,
        width: window.innerWidth,
        height: window.innerHeight,
      });
    },
    { passive: false },
  );

  window.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (isCameraZoomShortcut(event)) {
      event.preventDefault();
      post({ type: "prototype:camera", kind: "key", key: event.key });
      return;
    }
    if (isArmSpaceShortcut(event)) {
      event.preventDefault();
      if (!spaceArmed) {
        spaceArmed = true;
        post({ type: "prototype:camera", kind: "arm", armed: true });
      }
    }
  });

  window.addEventListener("keyup", (event) => {
    if (isSpaceKey(event) && spaceArmed) {
      spaceArmed = false;
      post({ type: "prototype:camera", kind: "arm", armed: false });
    }
  });

  window.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 1 || !event.isPrimary) return;
      event.preventDefault();
      if (stopMiddlePan) {
        stopMiddlePan();
        stopMiddlePan = null;
      }
      let lastX = event.screenX;
      let lastY = event.screenY;
      stopMiddlePan = bindDrag(document.documentElement, event, {
        onMove({ event: moveEvent }) {
          // Use screen deltas because the scaled iframe moves under the pointer during pan.
          const dx = moveEvent.screenX - lastX;
          const dy = moveEvent.screenY - lastY;
          lastX = moveEvent.screenX;
          lastY = moveEvent.screenY;
          if (dx !== 0 || dy !== 0) {
            post({ type: "prototype:camera", kind: "pan", dx, dy });
          }
        },
        onEnd() {
          stopMiddlePan = null;
          post({ type: "prototype:camera", kind: "pan-end" });
        },
      });
    },
    { capture: true },
  );

  window.addEventListener("blur", releaseCamera);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") releaseCamera();
  });
}

post({ type: "prototype:ready" });
reportWebMcpTools();
