import {
  createChange,
  createResize,
  css,
  definePrimitive,
  live,
  type ChangeDetails,
  type ChangeOptions,
  type ResizeBox,
  type ResizeDraft,
  type ResizeHandle,
  type ResizeReason,
} from "@ui-sdk/core";

export type FloatingBox = ResizeBox;
export type FloatingRect = { left: number; top: number; right: number; bottom: number };
export type FloatingSize = { width: number; height: number };
export type FloatingMeasurement = { bounds: FloatingRect; self: FloatingRect };
export type FloatingBounds = "parent" | "viewport" | (() => FloatingRect);
export type FloatingSizing = "box" | "auto";
export type FloatingResizeEdge = Exclude<ResizeHandle, "move">;
export type FloatingBoxChangeReason = ResizeReason | "move-key" | "reset";
export type FloatingMaximizedChangeReason = "trigger-press" | "imperative";

export type FloatingWindowOptions = {
  box?: FloatingBox | null;
  defaultBox?: FloatingBox | null;
  onBoxChange?: (box: FloatingBox | null, details: ChangeDetails<FloatingBoxChangeReason>) => void;
  maximized?: boolean;
  defaultMaximized?: boolean;
  onMaximizedChange?: (
    maximized: boolean,
    details: ChangeDetails<FloatingMaximizedChangeReason>,
  ) => void;
  bounds?: FloatingBounds;
  margin?: number;
  min?: FloatingSize;
  max?: FloatingSize;
  resizable?: false | readonly ResizeHandle[];
  maximizable?: boolean;
  sizing?: FloatingSizing;
  dragFromFrame?: boolean;
  keyStep?: number;
  keyLargeStep?: number;
  disabled?: boolean;
  onActivate?: () => void;
  measure?: (rootEl: HTMLElement) => FloatingMeasurement | null;
  label?: string;
};

type FloatingBoundsMode = "parent" | "viewport" | "custom";

export type FloatingWindowState = ReturnType<typeof optionFields> & {
  box: FloatingBox | null;
  draft: ResizeDraft | null;
  maximized: boolean;
  measured: FloatingMeasurement | null;
};

const WINDOW_KEY = "window";
const ALL_RESIZE_EDGES = ["n", "e", "s", "w", "ne", "nw", "se", "sw"] as const;
const TITLEBAR_EXCLUDE =
  '[data-floating-window-no-drag], [data-resize-handle], [popover], button, a, input, textarea, select, label, [contenteditable], [role="button"], [role="textbox"], [role="combobox"], [role="listbox"], [role="option"], [role="menu"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';
const FRAME_EXCLUDE = `[data-floating-overlay-content], ${TITLEBAR_EXCLUDE}`;
const ARROW_VECTORS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const boundsModeOf = (bounds: FloatingBounds | undefined): FloatingBoundsMode =>
  typeof bounds === "function" ? "custom" : bounds === "viewport" ? "viewport" : "parent";
const isEdgeResizable = (resizable: false | readonly ResizeHandle[], edge: ResizeHandle) =>
  edge === "move" || (resizable !== false && resizable.includes(edge));
const isInteractive = (target: EventTarget | null, boundary: Element, selector: string) => {
  if (!(target instanceof Element)) return false;
  const match = target.closest(selector);
  return match !== null && match !== boundary && boundary.contains(match);
};
const sameRect = (a: FloatingRect, b: FloatingRect) =>
  a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
const sameMeasurement = (a: FloatingMeasurement | null, b: FloatingMeasurement | null) =>
  a === b || (Boolean(a && b) && sameRect(a!.bounds, b!.bounds) && sameRect(a!.self, b!.self));
const toResizeReason = (reason: FloatingBoxChangeReason | undefined): ResizeReason =>
  reason === "drag" || reason === "resize-key" ? reason : "imperative";

function optionFields(options: FloatingWindowOptions) {
  return {
    sizing: (options.sizing ?? "box") as FloatingSizing,
    margin: options.margin ?? 0,
    min: options.min,
    max: options.max,
    resizable: (options.resizable ?? ALL_RESIZE_EDGES) as false | readonly ResizeHandle[],
    maximizable: options.maximizable ?? true,
    disabled: options.disabled ?? false,
    dragFromFrame: options.dragFromFrame ?? false,
    boundsMode: boundsModeOf(options.bounds),
  };
}

function isValidMeasurement(v: FloatingMeasurement | null): v is FloatingMeasurement {
  return (
    v !== null &&
    v.bounds.right - v.bounds.left > 0 &&
    v.bounds.bottom - v.bounds.top > 0 &&
    v.self.right - v.self.left > 0 &&
    v.self.bottom - v.self.top > 0
  );
}

function localBoundsOf(
  measured: FloatingMeasurement,
  mode: FloatingBoundsMode,
  margin: number,
): FloatingRect {
  const { left: bl, top: bt, right: br, bottom: bb } = measured.bounds;
  const custom = mode === "custom";
  const left = custom ? bl + margin : margin;
  const top = custom ? bt + margin : margin;
  return {
    left,
    top,
    right: Math.max(left, (custom ? br : br - bl) - margin),
    bottom: Math.max(top, (custom ? bb : bb - bt) - margin),
  };
}

function measuredSelfBox(measured: FloatingMeasurement, mode: FloatingBoundsMode): FloatingBox {
  const width = measured.self.right - measured.self.left;
  const height = measured.self.bottom - measured.self.top;
  return {
    x: mode === "custom" ? measured.self.left : measured.self.left - measured.bounds.left,
    y: mode === "custom" ? measured.self.top : measured.self.top - measured.bounds.top,
    width,
    height,
  };
}

function clampSize(
  box: FloatingBox,
  area: FloatingRect,
  min?: FloatingSize,
  max?: FloatingSize,
): FloatingSize {
  const availW = Math.max(1, area.right - area.left);
  const availH = Math.max(1, area.bottom - area.top);
  const minW = Math.min(min?.width ?? 1, availW);
  const minH = Math.min(min?.height ?? 1, availH);
  return {
    width: clamp(box.width, minW, Math.max(minW, max ? Math.min(max.width, availW) : availW)),
    height: clamp(box.height, minH, Math.max(minH, max ? Math.min(max.height, availH) : availH)),
  };
}

function clampUnmeasured(box: FloatingBox, state: FloatingWindowState): FloatingBox {
  if (state.sizing === "auto") return { ...box };
  const minW = state.min?.width ?? 1;
  const minH = state.min?.height ?? 1;
  return {
    x: box.x,
    y: box.y,
    width: clamp(box.width, minW, Math.max(minW, state.max?.width ?? Infinity)),
    height: clamp(box.height, minH, Math.max(minH, state.max?.height ?? Infinity)),
  };
}

function clampBox(box: FloatingBox, state: FloatingWindowState): FloatingBox {
  if (!isValidMeasurement(state.measured)) return clampUnmeasured(box, state);
  const area = localBoundsOf(state.measured, state.boundsMode, state.margin);
  const size =
    state.sizing === "auto"
      ? {
          width: state.measured.self.right - state.measured.self.left,
          height: state.measured.self.bottom - state.measured.self.top,
        }
      : clampSize(box, area, state.min, state.max);
  return {
    x: clamp(box.x, area.left, Math.max(area.left, area.right - size.width)),
    y: clamp(box.y, area.top, Math.max(area.top, area.bottom - size.height)),
    ...size,
  };
}

export const fittedBox = (state: FloatingWindowState): FloatingBox | null =>
  state.maximized ? null : (state.draft?.box ?? (state.box ? clampBox(state.box, state) : null));

const formatBoxStyle = (box: FloatingBox | null, sizing: FloatingSizing) => {
  if (!box) return undefined;
  const pos = { left: `${box.x}px`, top: `${box.y}px`, right: "auto", bottom: "auto" };
  return css(
    sizing === "auto" ? pos : { ...pos, width: `${box.width}px`, height: `${box.height}px` },
  );
};

function domMeasure(el: HTMLElement, bounds: FloatingBounds | undefined) {
  const self = el.getBoundingClientRect();
  const win = el.ownerDocument.defaultView;
  let boundsRect: FloatingRect | null = null;
  if (typeof bounds === "function") boundsRect = bounds();
  else if (bounds === "viewport" && win) {
    boundsRect = { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
  } else if (bounds !== "viewport" && el.parentElement) {
    boundsRect = el.parentElement.getBoundingClientRect();
  }
  const result = boundsRect ? { bounds: boundsRect, self } : null;
  return isValidMeasurement(result) ? result : null;
}

function readMeasurement(el: HTMLElement | null, options: FloatingWindowOptions) {
  if (!el) return null;
  if (!options.measure) return domMeasure(el, options.bounds);
  const raw = options.measure(el);
  if (!raw) return null;
  const bounds = typeof options.bounds === "function" ? options.bounds() : raw.bounds;
  const resolved = { bounds, self: raw.self };
  return isValidMeasurement(resolved) ? resolved : null;
}

function arrowDelta(key: string, step: number, handle: ResizeHandle): [number, number] | null {
  const vector = ARROW_VECTORS[key];
  if (!vector) return null;
  const [vx, vy] = vector;
  const okX = vx !== 0 && (handle === "move" || handle.includes("e") || handle.includes("w"));
  const okY = vy !== 0 && (handle === "move" || handle.includes("n") || handle.includes("s"));
  return okX || okY ? [vx * step, vy * step] : null;
}

function observeElementResize(el: HTMLElement, onResize: () => void): () => void {
  const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
  observer?.observe(el);
  if (el.parentElement) observer?.observe(el.parentElement);
  const win = el.ownerDocument.defaultView;
  win?.addEventListener("resize", onResize);
  return () => {
    observer?.disconnect();
    win?.removeEventListener("resize", onResize);
  };
}

const isBlockedForKey = (state: FloatingWindowState, e: KeyboardEvent) =>
  state.disabled || state.maximized || state.draft !== null || e.altKey || e.ctrlKey || e.metaKey;

export const floatingWindow = definePrimitive({
  name: "floating-window",
  options: {
    box: "value",
    defaultBox: "value",
    onBoxChange: "callback",
    maximized: "boolean",
    defaultMaximized: "boolean",
    onMaximizedChange: "callback",
    bounds: "value",
    margin: "number",
    min: "value",
    max: "value",
    resizable: "value",
    maximizable: "boolean",
    sizing: "string",
    dragFromFrame: "boolean",
    keyStep: "number",
    keyLargeStep: "number",
    disabled: "boolean",
    onActivate: "callback",
    measure: "value",
    label: "string",
  },
  controlled: ["box", "maximized"],
  live: ["draft", "measured"],
  state: (options: FloatingWindowOptions): FloatingWindowState => ({
    box: options.box !== undefined ? options.box : (options.defaultBox ?? null),
    draft: null,
    maximized: options.maximized ?? options.defaultMaximized ?? false,
    measured: null,
    ...optionFields(options),
  }),
  sync: (options) => {
    const patch: Partial<FloatingWindowState> = optionFields(options);
    if (options.box !== undefined) patch.box = options.box;
    if (options.maximized !== undefined) patch.maximized = options.maximized;
    return patch;
  },
  api: (context) => {
    const change = createChange(context);
    let rootEl: HTMLElement | null = null;

    function measureNow(): FloatingMeasurement | null {
      const next = readMeasurement(rootEl, context.options());
      // Skip 0x0 containers (e.g. hidden tabs) so intent and prior measurements are preserved.
      if (!next) return null;
      if (!sameMeasurement(context.store.get().measured, next)) {
        context.store.set({ measured: next });
      }
      return next;
    }

    const resize = createResize(context, {
      boxes: (state): Record<string, ResizeBox> => {
        const current =
          fittedBox(state) ??
          (state.measured ? measuredSelfBox(state.measured, state.boundsMode) : null);
        return current ? { [WINDOW_KEY]: current } : {};
      },
      draft: "draft",
      set: (value, details) => {
        const next = value[WINDOW_KEY];
        return next ? change("box", next, { reason: details.reason, event: details.event }) : false;
      },
      min: () => context.options().min ?? { width: 1, height: 1 },
      max: () => context.options().max,
      bounds: () => {
        const state = context.store.get();
        return isValidMeasurement(state.measured)
          ? localBoundsOf(state.measured, state.boundsMode, state.margin)
          : undefined;
      },
      step: () => 1,
      largeStep: () => 10,
      disabled: () => {
        const state = context.store.get();
        return state.disabled || state.maximized;
      },
      label: () => context.options().label,
    });

    function ensureBoxReady(): boolean {
      const state = context.store.get();
      return !state.disabled && !state.maximized && Boolean(state.box || measureNow());
    }

    function applyDelta(
      handle: ResizeHandle,
      dx: number,
      dy: number,
      details?: ChangeOptions<FloatingBoxChangeReason>,
    ) {
      if (!isEdgeResizable(context.store.get().resizable, handle) || !ensureBoxReady())
        return false;
      return resize.resizeBy(WINDOW_KEY, handle, dx, dy, {
        reason: toResizeReason(details?.reason),
        event: details?.event,
      });
    }

    function reset(details?: ChangeOptions<FloatingBoxChangeReason>) {
      const state = context.store.get();
      if (state.disabled || state.maximized) return false;
      const reason = details?.reason ?? "reset";
      return change("box", null, {
        reason,
        event: reason === "reset" ? undefined : details?.event,
      });
    }

    function setMaximized(
      maximized: boolean,
      details?: ChangeOptions<FloatingMaximizedChangeReason>,
    ) {
      const state = context.store.get();
      if (state.disabled || !state.maximizable) return false;
      return change("maximized", maximized, {
        reason: details?.reason ?? "imperative",
        event: details?.event,
      });
    }

    function startHandleDrag(
      event: PointerEvent,
      handle: ResizeHandle,
      el: HTMLElement | undefined,
      exclude?: string,
    ) {
      if (!el || event.defaultPrevented || (exclude && isInteractive(event.target, el, exclude)))
        return;
      event.stopPropagation();
      context.options().onActivate?.();
      startDrag(event, handle, el);
    }

    function startDrag(event: PointerEvent, handle: ResizeHandle, el: HTMLElement) {
      const state = context.store.get();
      if (state.disabled || state.maximized || !isEdgeResizable(state.resizable, handle)) return;
      if (measureNow() || state.box) resize.pointerdown(event, WINDOW_KEY, handle, el);
    }

    function handleKeyDown(event: KeyboardEvent, handle: ResizeHandle): boolean {
      if (isBlockedForKey(context.store.get(), event)) return false;
      if (event.key === "Home" && handle === "move") {
        event.preventDefault();
        event.stopPropagation();
        reset({ reason: "move-key", event });
        return true;
      }
      const opts = context.options();
      const step = event.shiftKey ? (opts.keyLargeStep ?? 40) : (opts.keyStep ?? 10);
      const delta = arrowDelta(event.key, step, handle);
      if (!delta || !ensureBoxReady()) return false;
      event.preventDefault();
      event.stopPropagation();
      resize.resizeBy(WINDOW_KEY, handle, delta[0], delta[1], { reason: "resize-key", event });
      return true;
    }

    function bindRoot(el: HTMLElement): () => void {
      rootEl = el;
      measureNow();
      const unobserve = observeElementResize(el, () => {
        if (context.store.get().draft === null) measureNow();
      });
      return () => {
        unobserve();
        if (rootEl === el) rootEl = null;
      };
    }

    return {
      moveBy: (dx: number, dy: number, details?: ChangeOptions<FloatingBoxChangeReason>) =>
        applyDelta("move", dx, dy, details),
      resizeBy: applyDelta,
      reset,
      setMaximized,
      toggleMaximized: (event?: Event) =>
        setMaximized(!context.store.get().maximized, { reason: "trigger-press", event }),
      fitted: (state?: FloatingWindowState) => fittedBox(state ?? context.store.get()),
      measureNow,
      resize,
      startDrag,
      startHandleDrag,
      handleKeyDown,
      bindRoot,
      activate: () => context.options().onActivate?.(),
    };
  },
  slots: (slot) => ({
    root: slot({
      attrs: (state) => ({
        tabindex: !state.disabled && state.dragFromFrame ? "0" : undefined,
        "data-maximized": state.maximized ? "" : undefined,
        "data-disabled": state.disabled ? "" : undefined,
        style: state.maximized ? undefined : formatBoxStyle(state.box, state.sizing),
      }),
      live: live((state) => {
        const handle = state.draft?.handle;
        return {
          "data-dragging": handle === "move" ? "" : undefined,
          "data-resizing": handle && handle !== "move" ? handle : undefined,
          style: formatBoxStyle(fittedBox(state), state.sizing),
        };
      }),
      on: {
        focusin: (_event, { api }) => api.activate(),
        pointerdown: (event, { el, api, store }) => {
          api.activate();
          if (!el || event.defaultPrevented || !store.get().dragFromFrame) return;
          if (!isInteractive(event.target, el, FRAME_EXCLUDE)) api.startDrag(event, "move", el);
        },
        keydown: (event, { el, api }) => {
          if (el && event.target === el) api.handleKeyDown(event, "move");
        },
      },
      bind: (el, { api }) => api.bindRoot(el),
    }),
    titlebar: slot({
      attrs: (state) => ({
        "data-disabled": state.disabled ? "" : undefined,
        style: state.disabled || state.maximized ? undefined : "touch-action: none",
      }),
      on: {
        pointerdown: (event, { el, api }) =>
          api.startHandleDrag(event, "move", el, TITLEBAR_EXCLUDE),
        dblclick: (event, { el, api }) => {
          if (el && !event.defaultPrevented && !isInteractive(event.target, el, TITLEBAR_EXCLUDE)) {
            api.toggleMaximized(event);
          }
        },
      },
    }),
    "move-handle": slot({
      attrs: (state) => ({
        type: "button",
        tabindex: "0",
        "aria-disabled": state.disabled || state.maximized ? "true" : undefined,
        style: state.disabled || state.maximized ? undefined : "touch-action: none",
      }),
      on: {
        pointerdown: (event, { el, api }) => api.startHandleDrag(event, "move", el),
        keydown: (event, { api }) => api.handleKeyDown(event, "move"),
      },
    }),
    "resize-handle": slot<{ edge: FloatingResizeEdge; id?: string }>({
      props: { edge: "string", id: "id" },
      present: (state, { props }) =>
        !state.maximized && isEdgeResizable(state.resizable, props.edge),
      attrs: (state, { props, api }) => ({
        type: "button",
        tabindex: "0",
        "aria-disabled": state.disabled ? "true" : undefined,
        ...api.resize.handleAttrs(props.edge),
      }),
      on: {
        pointerdown: (event, { el, api, props }) => api.startHandleDrag(event, props.edge, el),
        keydown: (event, { api, props }) => api.handleKeyDown(event, props.edge),
      },
    }),
    content: slot({ attrs: () => ({ "data-floating-overlay-content": "" }) }),
    shield: slot({
      attrs: () => ({ "aria-hidden": "true" }),
      live: live((state) => ({ "data-active": state.draft !== null ? "" : undefined })),
    }),
    "maximize-trigger": slot({
      attrs: (state) => ({
        type: "button",
        tabindex: "0",
        "aria-pressed": String(state.maximized),
        "aria-disabled": state.disabled || !state.maximizable ? "true" : undefined,
      }),
      press: ({ api }, event) => api.toggleMaximized(event),
      on: {
        keydown: (event, { el, api }) => {
          if (el?.tagName === "BUTTON" || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          api.toggleMaximized(event);
        },
      },
    }),
  }),
  agent: { actions: ["moveBy", "resizeBy", "reset", "setMaximized"] },
});
