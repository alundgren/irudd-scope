import {
  announce,
  createChange,
  createController,
  createViewport,
  css,
  definePrimitive,
  live,
  type CanvasRect,
  type ChangeDetails,
  type PrimitiveContext,
  type SlotFactory,
  type Viewport,
  type ViewportPadding,
  type ViewportReason,
} from "@ui-sdk/core";

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 4;
export const FIT_PADDING = 48;
export const DEFAULT_ZOOM_FACTOR = 1.25;

const DEFAULT_VIEWPORT: Viewport = { x: 0, y: 0, zoom: 1 };
const DEFAULT_SIZE: CanvasSize = { width: 1200, height: 800 };
const CULL_MARGIN_PX = 400;
const CULL_RECOMPUTE_PX = 200;
const ZOOM_EPSILON = 1e-6;
const STEP_EPSILON = 0.005;

export type CanvasCamera = { x: number; y: number; zoom: number };
export type Bounds = { x: number; y: number; w: number; h: number };
export type CanvasSize = { width: number; height: number };
export type CanvasRestTarget = CanvasRect | "identity" | null;
export type CanvasPlainWheel = "pan" | "passthrough";
export type CanvasSurfaceReason =
  | ViewportReason
  | "trigger-press"
  | "reset"
  | "fit"
  | "rest"
  | "bridge";

export type CanvasSurfaceChangeDetails = { reason?: CanvasSurfaceReason; event?: Event };

export type CanvasSurfaceBridge = {
  zoomAt: (factor: number, clientPoint?: { x: number; y: number }) => boolean;
  zoomStep: (direction: 1 | -1) => boolean;
  rest: () => boolean;
  arm: (on: boolean) => boolean;
  panBy: (dx: number, dy: number) => boolean;
  release: () => void;
};

export type CanvasSurfaceOptions = {
  viewport?: Viewport;
  defaultViewport?: Viewport;
  onViewportChange?: (viewport: Viewport, details: ChangeDetails<CanvasSurfaceReason>) => void;
  minZoom?: number;
  maxZoom?: number;
  zoomSteps?: readonly number[];
  plainWheel?: CanvasPlainWheel;
  locked?: boolean;
  onUnlock?: (viewport: Viewport, details: { reason: CanvasSurfaceReason; event?: Event }) => void;
  rest?: () => CanvasRestTarget;
  disabled?: boolean;
  active?: boolean;
  onSurfacePress?: (event: PointerEvent) => void;
  message?: (zoom: number) => string;
  controller?: CanvasSurfaceApi;
};

export type CanvasSurfaceState = {
  viewport: Viewport;
  armed: boolean;
  panning: boolean;
  size: CanvasSize;
  resting: boolean;
  zoomPercent: number;
  cull: CanvasRect;
  minZoom: number;
  maxZoom: number;
  plainWheel: CanvasPlainWheel;
  locked: boolean;
  disabled: boolean;
  active: boolean;
};

export type CreateCanvasSurfaceConfig<Slot extends string = string> = { slot?: Slot };

const normalizeZero = (n: number) => (n === 0 ? 0 : n);
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isFinitePoint = (v: unknown): v is { x: number; y: number } =>
  typeof v === "object" &&
  v !== null &&
  isFiniteNumber((v as { x?: unknown }).x) &&
  isFiniteNumber((v as { y?: unknown }).y);
const isFiniteRect = (v: unknown): v is CanvasRect =>
  typeof v === "object" &&
  v !== null &&
  isFiniteNumber((v as CanvasRect).left) &&
  isFiniteNumber((v as CanvasRect).top) &&
  isFiniteNumber((v as CanvasRect).right) &&
  isFiniteNumber((v as CanvasRect).bottom);
const isFiniteViewport = (v: Viewport) =>
  isFiniteNumber(v.x) && isFiniteNumber(v.y) && isFiniteNumber(v.zoom) && v.zoom > 0;
const clampZoom = (zoom: number, min: number, max: number) => Math.min(max, Math.max(min, zoom));
const sameViewport = (a: Viewport, b: Viewport) => a.x === b.x && a.y === b.y && a.zoom === b.zoom;
const sameSize = (a: CanvasSize, b: CanvasSize) => a.width === b.width && a.height === b.height;
const isAtIdentityZoom = (zoom: number) => Math.abs(zoom - 1) < ZOOM_EPSILON;
const canApplyViewport = (state: CanvasSurfaceState, raw: Viewport, isRest: boolean) =>
  (!state.disabled || isRest) && isFiniteViewport(raw);
const isLockedIdentity = (state: CanvasSurfaceState, nextZoom: number, isRest: boolean) =>
  state.locked && !isRest && isAtIdentityZoom(nextZoom);
const shouldUnlock = (state: CanvasSurfaceState, nextZoom: number, isRest: boolean) =>
  state.locked && !isRest && !isAtIdentityZoom(nextZoom) && isAtIdentityZoom(state.viewport.zoom);
const eventForReason = (reason: CanvasSurfaceReason, event?: Event) =>
  reason === "imperative" || reason === "reset" ? undefined : event;
const atMaxZoom = (state: CanvasSurfaceState) =>
  state.zoomPercent >= Math.round(state.maxZoom * 100);
const atMinZoom = (state: CanvasSurfaceState) =>
  state.zoomPercent <= Math.round(state.minZoom * 100);

export function cameraToViewport(camera: CanvasCamera): Viewport {
  return {
    x: normalizeZero(-camera.x * camera.zoom),
    y: normalizeZero(-camera.y * camera.zoom),
    zoom: camera.zoom,
  };
}

export function viewportToCamera(viewport: Viewport): CanvasCamera {
  return {
    x: normalizeZero(-viewport.x / viewport.zoom),
    y: normalizeZero(-viewport.y / viewport.zoom),
    zoom: viewport.zoom,
  };
}

export function boundsOf(frames: readonly Bounds[]): Bounds | undefined {
  if (!frames.length) return undefined;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const frame of frames) {
    if (frame.x < left) left = frame.x;
    if (frame.y < top) top = frame.y;
    if (frame.x + frame.w > right) right = frame.x + frame.w;
    if (frame.y + frame.h > bottom) bottom = frame.y + frame.h;
  }
  return { x: left, y: top, w: right - left, h: bottom - top };
}

export function boundsToRect(bounds: Bounds): CanvasRect {
  return {
    left: bounds.x,
    top: bounds.y,
    right: bounds.x + bounds.w,
    bottom: bounds.y + bounds.h,
  };
}

function visibleRectFor(viewport: Viewport, size: CanvasSize): CanvasRect {
  const left = normalizeZero(-viewport.x / viewport.zoom);
  const top = normalizeZero(-viewport.y / viewport.zoom);
  return {
    left,
    top,
    right: left + size.width / viewport.zoom,
    bottom: top + size.height / viewport.zoom,
  };
}

function computeCullRect(viewport: Viewport, size: CanvasSize): CanvasRect {
  const visible = visibleRectFor(viewport, size);
  const pad = CULL_MARGIN_PX / viewport.zoom;
  return {
    left: visible.left - pad,
    top: visible.top - pad,
    right: visible.right + pad,
    bottom: visible.bottom + pad,
  };
}

function isCullStale(cull: CanvasRect, viewport: Viewport, size: CanvasSize): boolean {
  const visible = visibleRectFor(viewport, size);
  const inner = CULL_RECOMPUTE_PX / viewport.zoom;
  const nearEdge =
    visible.left - inner < cull.left ||
    visible.top - inner < cull.top ||
    visible.right + inner > cull.right ||
    visible.bottom + inner > cull.bottom;
  if (nearEdge) return true;
  const desiredW = (size.width + CULL_MARGIN_PX * 2) / viewport.zoom;
  const desiredH = (size.height + CULL_MARGIN_PX * 2) / viewport.zoom;
  return cull.right - cull.left > desiredW * 3 || cull.bottom - cull.top > desiredH * 3;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

function shortcutAction(event: KeyboardEvent): 1 | -1 | 0 | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  if (event.key === "0") return 0;
  if (event.key === "+" || event.key === "=") return 1;
  if (event.key === "-" || event.key === "_") return -1;
  return null;
}

function nextZoomStep(
  current: number,
  direction: 1 | -1,
  minZoom: number,
  maxZoom: number,
  steps?: readonly number[],
): number {
  const sorted = steps?.filter(isFiniteNumber).sort((a, b) => a - b);
  if (sorted && sorted.length > 0) {
    const pick =
      direction > 0
        ? (sorted.find((s) => s > current + STEP_EPSILON) ?? sorted[sorted.length - 1]!)
        : ([...sorted].reverse().find((s) => s < current - STEP_EPSILON) ?? sorted[0]!);
    return clampZoom(pick, minZoom, maxZoom);
  }
  const target = direction > 0 ? current * DEFAULT_ZOOM_FACTOR : current / DEFAULT_ZOOM_FACTOR;
  return clampZoom(target, minZoom, maxZoom);
}

const VIEWPORT_REASONS = new Set<string>([
  "wheel",
  "drag",
  "pinch",
  "zoom-key",
  "focus-in",
  "find-in-page",
]);
const toViewportReason = (reason: CanvasSurfaceReason | undefined): ViewportReason =>
  reason && VIEWPORT_REASONS.has(reason) ? (reason as ViewportReason) : "imperative";

function zoomRange(options: CanvasSurfaceOptions) {
  const minZoom =
    isFiniteNumber(options.minZoom) && options.minZoom > 0 ? options.minZoom : MIN_ZOOM;
  const maxZoom =
    isFiniteNumber(options.maxZoom) && options.maxZoom >= minZoom
      ? options.maxZoom
      : Math.max(minZoom, MAX_ZOOM);
  return { minZoom, maxZoom };
}

function normalizeViewport(raw: Viewport, minZoom: number, maxZoom: number): Viewport {
  return {
    x: normalizeZero(raw.x),
    y: normalizeZero(raw.y),
    zoom: clampZoom(raw.zoom, minZoom, maxZoom),
  };
}

export const canvasSurfaceLive = ["viewport", "armed", "panning", "size"] as const;

export const canvasSurfaceOptionSchema = {
  viewport: "value",
  defaultViewport: "value",
  onViewportChange: "callback",
  minZoom: "number",
  maxZoom: "number",
  zoomSteps: "value",
  plainWheel: "string",
  locked: "boolean",
  onUnlock: "callback",
  rest: "callback",
  disabled: "boolean",
  active: "boolean",
  onSurfacePress: "callback",
  message: "callback",
  controller: "value",
} as const;

export function canvasSurfaceState(options: CanvasSurfaceOptions): CanvasSurfaceState {
  const { minZoom, maxZoom } = zoomRange(options);
  const viewport = normalizeViewport(
    options.viewport ?? options.defaultViewport ?? DEFAULT_VIEWPORT,
    minZoom,
    maxZoom,
  );
  return {
    viewport,
    armed: false,
    panning: false,
    size: DEFAULT_SIZE,
    resting: true,
    zoomPercent: Math.round(viewport.zoom * 100),
    cull: computeCullRect(viewport, DEFAULT_SIZE),
    minZoom,
    maxZoom,
    plainWheel: options.plainWheel ?? "pan",
    locked: options.locked ?? false,
    disabled: options.disabled ?? false,
    active: options.active ?? true,
  };
}

export function canvasSurfaceSync(options: CanvasSurfaceOptions): Partial<CanvasSurfaceState> {
  const { minZoom, maxZoom } = zoomRange(options);
  const patch: Partial<CanvasSurfaceState> = {
    minZoom,
    maxZoom,
    plainWheel: options.plainWheel ?? "pan",
    locked: options.locked ?? false,
    disabled: options.disabled ?? false,
    active: options.active ?? true,
  };
  if (options.viewport !== undefined) {
    const viewport = normalizeViewport(options.viewport, minZoom, maxZoom);
    patch.viewport = viewport;
    patch.zoomPercent = Math.round(viewport.zoom * 100);
  }
  return patch;
}

type SurfaceBinder = {
  getState: () => CanvasSurfaceState;
  setPanning: (panning: boolean) => void;
  arm: (on: boolean) => boolean;
  hasPanEnd: () => boolean;
  startPanTracking: (win: Window | null, disarmOnEnd: boolean) => void;
  viewport: ReturnType<typeof createViewport<CanvasSurfaceState>>;
  zoomAt: (
    factor: number,
    clientPoint?: { x: number; y: number },
    details?: CanvasSurfaceChangeDetails,
  ) => boolean;
  zoomStep: (direction: 1 | -1, details?: CanvasSurfaceChangeDetails) => boolean;
  resetZoom: (details?: CanvasSurfaceChangeDetails) => boolean;
  panBy: (dx: number, dy: number, details?: CanvasSurfaceChangeDetails) => boolean;
  measureSurface: (el: HTMLElement) => void;
  release: () => void;
};

const SPACE_OVERLAY_SELECTOR = '[role="menu"], [role="listbox"], [role="dialog"], [popover]';
const SPACE_INTERACTIVE_SELECTOR =
  'button, a[href], summary, [role="button"], [role="checkbox"], [role="switch"], [role="radio"], [role="tab"], [role="combobox"], [role="slider"]';

function inSpaceOverlay(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(SPACE_OVERLAY_SELECTOR) !== null;
}

function isSpaceInteractive(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(SPACE_INTERACTIVE_SELECTOR) !== null;
}

function attachSurfaceListeners(el: HTMLElement, host: SurfaceBinder): () => void {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const unbindPan = host.viewport.bindPan(el);
  let spaceTarget: HTMLElement | null = null;

  const onWheel = (event: WheelEvent) => {
    const state = host.getState();
    if (state.disabled || !state.active) return;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      host.zoomAt(
        Math.exp(-event.deltaY / 200),
        { x: event.clientX, y: event.clientY },
        { reason: "wheel", event },
      );
      return;
    }
    if (state.plainWheel === "passthrough") return;
    event.preventDefault();
    const sideways = event.shiftKey && event.deltaX === 0;
    host.panBy(-(sideways ? event.deltaY : event.deltaX), -(sideways ? 0 : event.deltaY), {
      reason: "wheel",
      event,
    });
  };

  const onCapturePointerDown = (event: PointerEvent) => {
    const state = host.getState();
    if (state.disabled) return;
    if (state.armed && event.button === 0) {
      event.stopImmediatePropagation();
      event.preventDefault();
      // Blur any focused button so releasing Space after a Space+drag pan does not activate it.
      if (spaceTarget && spaceTarget !== el) spaceTarget.blur();
      spaceTarget = null;
      host.startPanTracking(win, true);
      host.viewport.pointerdown(event);
    } else if (event.button === 1 && !state.locked) {
      host.startPanTracking(win, false);
    }
  };

  const onWindowKeyDown = (event: KeyboardEvent) => {
    const state = host.getState();
    if (!state.active || state.disabled || event.defaultPrevented || isTypingTarget(event.target))
      return;
    if (
      (event.key === " " || event.code === "Space") &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !state.locked &&
      !inSpaceOverlay(event.target)
    ) {
      if (!isSpaceInteractive(event.target)) {
        event.preventDefault();
      } else if (event.target instanceof HTMLElement) {
        spaceTarget = event.target;
      }
      if (!state.armed) host.arm(true);
      return;
    }
    const action = shortcutAction(event);
    if (action === null) return;
    event.preventDefault();
    if (action === 0) host.resetZoom({ reason: "zoom-key", event });
    else host.zoomStep(action, { reason: "zoom-key", event });
  };

  const onWindowKeyUp = (event: KeyboardEvent) => {
    if (event.key !== " " && event.code !== "Space") return;
    spaceTarget = null;
    if (host.getState().armed) host.arm(false);
  };

  const onRelease = () => {
    spaceTarget = null;
    host.release();
  };
  // Non-passive wheel is required so Chromium allows preventDefault on pan and pinch zoom.
  el.addEventListener("wheel", onWheel, { passive: false });
  el.addEventListener("pointerdown", onCapturePointerDown, { capture: true });
  win?.addEventListener("keydown", onWindowKeyDown);
  win?.addEventListener("keyup", onWindowKeyUp);
  win?.addEventListener("blur", onRelease);
  doc.addEventListener("visibilitychange", onRelease);

  const resizeObserver =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => host.measureSurface(el))
      : null;
  resizeObserver?.observe(el);

  const attrObserver =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          const hasPanning = el.hasAttribute("data-panning");
          if (hasPanning) host.setPanning(true);
          else if (!host.hasPanEnd()) host.setPanning(false);
        })
      : null;
  attrObserver?.observe(el, { attributes: true, attributeFilter: ["data-panning"] });
  host.measureSurface(el);

  return () => {
    host.release();
    unbindPan();
    el.removeEventListener("wheel", onWheel);
    el.removeEventListener("pointerdown", onCapturePointerDown, { capture: true });
    win?.removeEventListener("keydown", onWindowKeyDown);
    win?.removeEventListener("keyup", onWindowKeyUp);
    win?.removeEventListener("blur", onRelease);
    doc.removeEventListener("visibilitychange", onRelease);
    resizeObserver?.disconnect();
    attrObserver?.disconnect();
  };
}

export function createCanvasSurface<
  Options extends CanvasSurfaceOptions,
  State extends CanvasSurfaceState,
  Slot extends string = string,
>(context: PrimitiveContext<Options, State, Slot>, config?: CreateCanvasSurfaceConfig<Slot>) {
  const surfaceSlot = (config?.slot ?? "root") as Slot;
  const change = createChange(context);
  let surfaceEl: HTMLElement | null = null;
  let pendingReason: CanvasSurfaceReason | null = null;
  let stopPanEnd: (() => void) | null = null;
  let hasMeasured = false;

  const setPatch = (patch: Partial<CanvasSurfaceState>) =>
    context.store.set(patch as Partial<State>);

  function syncCoarseState(nextViewport: Viewport, nextSize: CanvasSize, nextResting?: boolean) {
    const current = context.store.get();
    const patch: Partial<CanvasSurfaceState> = {};
    const nextPercent = Math.round(nextViewport.zoom * 100);
    if (nextPercent !== current.zoomPercent) patch.zoomPercent = nextPercent;
    if (nextResting !== undefined && nextResting !== current.resting) patch.resting = nextResting;
    if (isCullStale(current.cull, nextViewport, nextSize))
      patch.cull = computeCullRect(nextViewport, nextSize);
    if (Object.keys(patch).length > 0) setPatch(patch);
  }

  context.onOptions((nextOptions, synced) => {
    const current = context.store.get();
    if ((nextOptions.disabled || nextOptions.locked) && (current.armed || current.panning))
      release();
    if (!synced || nextOptions.viewport === undefined) return;
    const nextVp = (synced as Partial<CanvasSurfaceState>).viewport ?? current.viewport;
    if (isCullStale(current.cull, nextVp, current.size)) {
      (synced as Partial<CanvasSurfaceState>).cull = computeCullRect(nextVp, current.size);
    }
  });

  function applyViewport(
    rawValue: Viewport,
    details: { reason: ViewportReason; event?: Event },
  ): boolean {
    const state = context.store.get();
    const reason = pendingReason ?? details.reason;
    const isRest = reason === "rest";
    if (!canApplyViewport(state, rawValue, isRest)) return false;

    const next = normalizeViewport(rawValue, state.minZoom, state.maxZoom);
    if (isLockedIdentity(state, next.zoom, isRest)) return false;
    if (sameViewport(state.viewport, next)) {
      if (isRest && !state.resting) setPatch({ resting: true });
      return false;
    }

    const event = eventForReason(reason, details.event);
    const committed = change(
      "viewport" as keyof State & string,
      next as State[keyof State & string],
      { reason: reason as never, event },
    );
    if (!committed) return false;

    const after = context.store.get();
    syncCoarseState(after.viewport, after.size, isRest);
    if (shouldUnlock(state, next.zoom, isRest)) {
      context.options().onUnlock?.(next, { reason, event });
    }
    return true;
  }

  const viewport = createViewport(context, {
    key: "viewport",
    surface: () => surfaceEl ?? context.element(surfaceSlot) ?? null,
    set: applyViewport,
    minZoom: () => context.store.get().minZoom,
    maxZoom: () => context.store.get().maxZoom,
    message: (zoom) => context.options().message?.(zoom) ?? `Zoom ${Math.round(zoom * 100)}%`,
  });

  function withReason<T>(reason: CanvasSurfaceReason, fn: () => T): T {
    const prev = pendingReason;
    pendingReason = reason;
    try {
      return fn();
    } finally {
      pendingReason = prev;
    }
  }

  const announceZoom = (reason: CanvasSurfaceReason) => {
    if (reason !== "zoom-key") return;
    const zoom = context.store.get().viewport.zoom;
    announce(context.options().message?.(zoom) ?? `Zoom ${Math.round(zoom * 100)}%`);
  };

  function setViewport(next: Viewport, details?: CanvasSurfaceChangeDetails): boolean {
    const reason = details?.reason ?? "imperative";
    return withReason(reason, () =>
      viewport.setViewport(next, { reason: toViewportReason(reason), event: details?.event }),
    );
  }

  function panBy(dx: number, dy: number, details?: CanvasSurfaceChangeDetails): boolean {
    if (!isFiniteNumber(dx) || !isFiniteNumber(dy)) return false;
    const reason = details?.reason ?? "imperative";
    return withReason(reason, () =>
      viewport.panBy(dx, dy, { reason: toViewportReason(reason), event: details?.event }),
    );
  }

  function zoomAt(
    factor: number,
    clientPoint?: { x: number; y: number },
    details?: CanvasSurfaceChangeDetails,
  ): boolean {
    if (!isFiniteNumber(factor) || factor <= 0) return false;
    if (clientPoint !== undefined && !isFinitePoint(clientPoint)) return false;
    const reason = details?.reason ?? "imperative";
    const ok = withReason(reason, () =>
      viewport.zoomBy(factor, clientPoint, {
        reason: toViewportReason(reason),
        event: details?.event,
      }),
    );
    if (ok) announceZoom(reason);
    return ok;
  }

  function zoomStep(direction: 1 | -1, details?: CanvasSurfaceChangeDetails): boolean {
    if (direction !== 1 && direction !== -1) return false;
    const state = context.store.get();
    if (state.disabled) return false;
    const nextZoom = nextZoomStep(
      state.viewport.zoom,
      direction,
      state.minZoom,
      state.maxZoom,
      context.options().zoomSteps,
    );
    if (Math.abs(nextZoom - state.viewport.zoom) < ZOOM_EPSILON) return false;
    const reason = details?.reason ?? "imperative";
    const ok = withReason(reason, () =>
      viewport.zoomTo(nextZoom, undefined, {
        reason: toViewportReason(reason),
        event: details?.event,
      }),
    );
    if (ok) announceZoom(reason);
    return ok;
  }

  function fitTo(
    rect?: CanvasRect,
    fitOptions?: { padding?: ViewportPadding; maxZoom?: number },
    details?: CanvasSurfaceChangeDetails,
  ): boolean {
    if (rect === undefined) return rest(details);
    if (context.store.get().disabled || !isFiniteRect(rect)) return false;
    const reason = details?.reason ?? "fit";
    return withReason(reason, () =>
      viewport.fit(
        rect,
        { padding: fitOptions?.padding ?? FIT_PADDING, maxZoom: fitOptions?.maxZoom ?? 1 },
        { reason: toViewportReason(reason), event: details?.event },
      ),
    );
  }

  function rest(details?: CanvasSurfaceChangeDetails): boolean {
    const restFn = context.options().rest;
    const target = restFn ? restFn() : "identity";
    if (target === null) return false;
    const ok = withReason("rest", () =>
      target === "identity"
        ? viewport.setViewport(DEFAULT_VIEWPORT, { reason: "imperative", event: details?.event })
        : viewport.fit(
            target,
            { padding: FIT_PADDING, maxZoom: 1 },
            { reason: "imperative", event: details?.event },
          ),
    );
    if (!ok) {
      const state = context.store.get();
      if (!state.disabled && !state.resting) {
        if (target === "identity" && sameViewport(state.viewport, DEFAULT_VIEWPORT)) {
          setPatch({ resting: true });
          return true;
        }
        if (
          target !== "identity" &&
          isFiniteRect(target) &&
          state.size.width > 0 &&
          state.size.height > 0
        ) {
          setPatch({ resting: true });
          return true;
        }
      }
    }
    return ok;
  }

  function resetZoom(details?: CanvasSurfaceChangeDetails): boolean {
    if (context.store.get().disabled) return false;
    const reason = details?.reason ?? "reset";
    const ok = context.options().rest
      ? rest(details)
      : withReason("rest", () =>
          viewport.zoomTo(1, undefined, {
            reason: toViewportReason(reason),
            event: details?.event,
          }),
        );
    if (ok) announceZoom(reason);
    return ok;
  }

  function release(): void {
    stopPanEnd?.();
    stopPanEnd = null;
    const state = context.store.get();
    if (state.armed || state.panning) setPatch({ armed: false, panning: false });
  }

  function startPanTracking(win: Window | null, disarmOnEnd: boolean) {
    stopPanEnd?.();
    stopPanEnd = null;
    if (!context.store.get().panning) setPatch({ panning: true });
    if (!win) return;
    const onEnd = () => {
      stopPanEnd?.();
      stopPanEnd = null;
      const cur = context.store.get();
      const patch: Partial<CanvasSurfaceState> = {};
      if (cur.panning) patch.panning = false;
      if (disarmOnEnd && cur.armed) patch.armed = false;
      if (Object.keys(patch).length > 0) setPatch(patch);
    };
    win.addEventListener("pointerup", onEnd, { capture: true, once: true });
    win.addEventListener("pointercancel", onEnd, { capture: true, once: true });
    stopPanEnd = () => {
      win.removeEventListener("pointerup", onEnd, { capture: true });
      win.removeEventListener("pointercancel", onEnd, { capture: true });
    };
  }

  function measureSurface(el: HTMLElement): void {
    const rect = el.getBoundingClientRect();
    // Skip 0x0 hidden containers so prior size and rest intent survive tab switches.
    if (rect.width <= 0 || rect.height <= 0) return;
    const nextSize: CanvasSize = { width: rect.width, height: rect.height };
    const current = context.store.get();
    const firstMeasure = !hasMeasured;
    hasMeasured = true;
    if (!sameSize(current.size, nextSize)) {
      setPatch({ size: nextSize });
      if (firstMeasure) setPatch({ cull: computeCullRect(current.viewport, nextSize) });
      else syncCoarseState(current.viewport, nextSize);
    }
    if (context.store.get().resting && context.options().rest) rest();
  }

  function bindSurface(el: HTMLElement): () => void {
    surfaceEl = el;
    const unbind = attachSurfaceListeners(el, {
      getState: () => context.store.get(),
      setPanning: (panning) => {
        if (context.store.get().panning !== panning) setPatch({ panning });
      },
      arm: (on) => bridge.arm(on),
      hasPanEnd: () => stopPanEnd !== null,
      startPanTracking,
      viewport,
      zoomAt,
      zoomStep,
      resetZoom,
      panBy,
      measureSurface,
      release,
    });
    return () => {
      unbind();
      if (surfaceEl === el) surfaceEl = null;
    };
  }

  function handleSurfacePress(event: PointerEvent) {
    const state = context.store.get();
    if (state.disabled) return;
    context.options().onSurfacePress?.(event);
    if (event.defaultPrevented || event.button !== 0 || state.locked) return;
    startPanTracking(surfaceEl?.ownerDocument.defaultView ?? null, false);
    viewport.pointerdown(event);
  }

  const bridge: CanvasSurfaceBridge = {
    zoomAt: (factor, clientPoint) => zoomAt(factor, clientPoint, { reason: "bridge" }),
    zoomStep: (direction) => zoomStep(direction, { reason: "bridge" }),
    rest: () => rest({ reason: "rest" }),
    arm: (on) => {
      const state = context.store.get();
      if (typeof on !== "boolean" || (on && (state.disabled || state.locked))) return false;
      if (state.armed !== on) setPatch({ armed: on });
      return true;
    },
    panBy: (dx, dy) => panBy(dx, dy, { reason: "bridge" }),
    release,
  };

  context.onDestroy(() => {
    release();
    surfaceEl = null;
  });

  return {
    viewport,
    bridge,
    setViewport,
    panBy,
    zoomAt,
    zoomStep,
    resetZoom,
    fitTo,
    rest,
    cull: () => context.store.get().cull,
    zoomPercent: () => context.store.get().zoomPercent,
    isResting: () => context.store.get().resting,
    isArmed: () => context.store.get().armed,
    isPanning: () => context.store.get().panning,
    size: () => context.store.get().size,
    bindSurface,
    handleSurfacePress,
  };
}

export type CanvasSurfaceApi = ReturnType<typeof createCanvasSurface>;
export type CanvasSurfaceController = CanvasSurfaceApi;
export const createCanvasSurfaceController = (): CanvasSurfaceController =>
  createController<CanvasSurfaceApi>();

function buttonKeyFallback(event: KeyboardEvent, el: HTMLElement | undefined, run: () => void) {
  if (el?.tagName === "BUTTON" || (event.key !== "Enter" && event.key !== " ")) return;
  event.preventDefault();
  run();
}

function zoomStepSlot<State extends CanvasSurfaceState, Api extends CanvasSurfaceApi>(
  slot: SlotFactory<State, Api>,
  direction: 1 | -1,
) {
  const isBlocked = (state: State) =>
    state.disabled || (direction > 0 ? atMaxZoom(state) : atMinZoom(state));
  return slot<{}, { disabled: boolean; zoomPercent: number }>({
    attrs: (state) => ({
      type: "button",
      "aria-disabled": isBlocked(state) ? "true" : undefined,
    }),
    state: (state) => ({ disabled: isBlocked(state), zoomPercent: state.zoomPercent }),
    press: ({ api, store }, event) => {
      if (!isBlocked(store.get())) api.zoomStep(direction, { reason: "trigger-press", event });
    },
    on: {
      keydown: (event, { el, api, store }) =>
        buttonKeyFallback(event, el, () => {
          if (!isBlocked(store.get())) api.zoomStep(direction, { reason: "trigger-press", event });
        }),
    },
  });
}

export function canvasSurfaceSlots<State extends CanvasSurfaceState, Api extends CanvasSurfaceApi>(
  slot: SlotFactory<State, Api>,
) {
  return {
    root: slot<
      {},
      {
        resting: boolean;
        zoomPercent: number;
        locked: boolean;
        disabled: boolean;
        cull: CanvasRect;
      }
    >({
      attrs: (state) => ({
        tabindex: state.disabled ? undefined : "0",
        "data-disabled": state.disabled ? "" : undefined,
        "data-locked": state.locked ? "" : undefined,
        "data-resting": state.resting ? "" : undefined,
        style: css({ "touch-action": "none" }),
      }),
      state: (state) => ({
        resting: state.resting,
        zoomPercent: state.zoomPercent,
        locked: state.locked,
        disabled: state.disabled,
        cull: state.cull,
      }),
      live: live((state) => ({ "data-armed": state.armed ? "" : undefined })),
      on: {
        pointerdown: (event, { el, api }) => {
          if (el && event.target === el) api.handleSurfacePress(event);
        },
      },
      bind: (el, { api }) => api.bindSurface(el),
    }),
    grid: slot({
      live: live((state) => ({
        style: css({
          "--canvas-x": `${state.viewport.x}px`,
          "--canvas-y": `${state.viewport.y}px`,
          "--canvas-zoom": String(state.viewport.zoom),
        }),
      })),
    }),
    world: slot({
      attrs: () => ({ style: css({ position: "absolute", left: "0", top: "0" }) }),
      live: live((state, { api }) => ({ style: api.viewport.style(state) })),
    }),
    shield: slot({
      attrs: () => ({ "aria-hidden": "true" }),
      live: live((state) => ({ "data-active": state.armed || state.panning ? "" : undefined })),
    }),
    "zoom-in": zoomStepSlot(slot, 1),
    "zoom-out": zoomStepSlot(slot, -1),
    "zoom-level": slot<{}, { zoomPercent: number; resting: boolean; disabled: boolean }>({
      attrs: (state) => ({
        type: "button",
        "data-resting": state.resting ? "" : undefined,
        "data-zoom-percent": String(state.zoomPercent),
        "aria-disabled": state.disabled || state.resting ? "true" : undefined,
      }),
      state: (state) => ({
        zoomPercent: state.zoomPercent,
        resting: state.resting,
        disabled: state.disabled || state.resting,
      }),
      press: ({ api, store }, event) => {
        const s = store.get();
        if (!s.disabled && !s.resting) api.resetZoom({ reason: "reset", event });
      },
      on: {
        keydown: (event, { el, api, store }) =>
          buttonKeyFallback(event, el, () => {
            const s = store.get();
            if (!s.disabled && !s.resting) api.resetZoom({ reason: "reset", event });
          }),
      },
    }),
    fit: slot<{}, { disabled: boolean; resting: boolean }>({
      attrs: (state) => ({
        type: "button",
        "aria-disabled": state.disabled ? "true" : undefined,
      }),
      state: (state) => ({ disabled: state.disabled, resting: state.resting }),
      press: ({ api, store }, event) => {
        if (!store.get().disabled) api.rest({ reason: "fit", event });
      },
      on: {
        keydown: (event, { el, api, store }) =>
          buttonKeyFallback(event, el, () => {
            if (!store.get().disabled) api.rest({ reason: "fit", event });
          }),
      },
    }),
  };
}

export const canvasSurface = definePrimitive({
  name: "canvas-surface",
  options: canvasSurfaceOptionSchema,
  controlled: ["viewport"],
  live: [...canvasSurfaceLive],
  state: (options: CanvasSurfaceOptions): CanvasSurfaceState => canvasSurfaceState(options),
  sync: (options) => canvasSurfaceSync(options),
  api: (context) => createCanvasSurface(context),
  slots: (slot) => canvasSurfaceSlots(slot),
  agent: { actions: ["zoomStep", "resetZoom", "fitTo", "rest", "panBy"] },
});
