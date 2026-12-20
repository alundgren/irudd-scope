import {
  bindDrag,
  bindDragPreview,
  createAutoScroll,
  createChange,
  definePrimitive,
  dragThreshold,
  isRTL,
  live,
  type ChangeDetails,
  type DragPreview,
  type PrimitiveContext,
} from "@ui-sdk/core";

export type TabDropEdge = "before" | "after";
export type DropZoneKind = "list" | "sink" | "dwell";
export type DropAxis = "horizontal" | "vertical";
export type TabDockMoveReason = "drag" | "keyboard" | "imperative";
export type TabDockCloseReason = "drag" | "keyboard" | "imperative";
export type TabDockChangeReason = TabDockMoveReason;

export type DropTarget = {
  zone: string;
  kind: DropZoneKind;
  target?: string;
  edge?: TabDropEdge;
};

export type DropDragState = {
  key: string;
  over: DropTarget | null;
} | null;

export type DropTargetsHitTest = (x: number, y: number, doc: Document) => DropTarget | null;

export type DropTargetsOptions<State extends { drag: DropDragState }> = {
  dwellDelay?: () => number;
  ignoreSelector?: string;
  disabled?: () => boolean;
  hitTest?: () => DropTargetsHitTest | undefined;
  onDropList?: (key: string, target: string, edge: TabDropEdge, event: PointerEvent) => void;
  onDropSink?: (key: string, zone: string, event: PointerEvent) => void;
  onDwell?: (zone: string) => void;
  onDragChange?: (dragging: boolean) => void;
  read?: (state: State) => DropDragState;
};

export type TabDockOptions = {
  items?: readonly string[];
  defaultItems?: readonly string[];
  onItemsChange?: (items: string[], details: ChangeDetails<TabDockChangeReason>) => void;
  drawerItems?: readonly string[];
  disabled?: boolean;
  dwellDelay?: number;
  hitTest?: DropTargetsHitTest;
  onReorder?: (
    key: string,
    target: string,
    edge: TabDropEdge,
    details: { reason: TabDockMoveReason; event?: Event },
  ) => void;
  onClose?: (key: string, details: { reason: TabDockCloseReason; event?: Event }) => void;
  onOpenRequest?: (details: { reason: "drag-hover" }) => void;
  onDragChange?: (dragging: boolean) => void;
};

export type TabDockState = {
  items: string[];
  drawerItems: readonly string[] | undefined;
  disabled: boolean;
  drag: DropDragState;
};

const DEFAULT_DWELL_MS = 350;
const DEFAULT_IGNORE_SELECTOR = "[data-tab-drag-ignore]";

function sameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.zone === b.zone && a.kind === b.kind && a.target === b.target && a.edge === b.edge;
}

function edgeForPoint(el: HTMLElement, x: number, y: number, axis: DropAxis): TabDropEdge {
  const rect = el.getBoundingClientRect();
  if (axis === "vertical") return y < rect.top + rect.height / 2 ? "before" : "after";
  const beforeHalf = x < rect.left + rect.width / 2;
  return (isRTL(el) ? !beforeHalf : beforeHalf) ? "before" : "after";
}

function hitTestDom(x: number, y: number, doc: Document, scopeId: string): DropTarget | null {
  const hit = doc.elementFromPoint(x, y);
  if (!hit) return null;
  const zoneEl = hit.closest<HTMLElement>("[data-drop-zone]");
  if (!zoneEl || (zoneEl.dataset.dropScope && zoneEl.dataset.dropScope !== scopeId)) return null;
  const zone = zoneEl.dataset.dropZone ?? "";
  const kind = zoneEl.dataset.dropKind as DropZoneKind | undefined;
  if (!zone || !kind) return null;
  if (kind === "sink" || kind === "dwell") return { zone, kind };
  const itemEl = hit.closest<HTMLElement>("[data-drop-item]");
  if (!itemEl || !zoneEl.contains(itemEl)) return null;
  const target = itemEl.dataset.dropItem;
  if (!target) return null;
  const axis: DropAxis = zoneEl.dataset.dropAxis === "vertical" ? "vertical" : "horizontal";
  return { zone, kind: "list", target, edge: edgeForPoint(itemEl, x, y, axis) };
}

function reorderList(
  items: readonly string[],
  key: string,
  target: string,
  edge: TabDropEdge,
): string[] | null {
  const from = items.indexOf(key);
  const to = items.indexOf(target);
  if (from < 0 || to < 0 || key === target) return null;
  const next = items.filter((entry) => entry !== key);
  const insertAt = next.indexOf(target) + (edge === "after" ? 1 : 0);
  next.splice(insertAt, 0, key);
  return next.every((entry, index) => entry === items[index]) ? null : next;
}

function readDomItemKeys(root: HTMLElement | null, zone: string, scopeId: string): string[] {
  const selector = `[data-drop-zone="${zone}"][data-drop-scope="${scopeId}"]`;
  const container = root?.querySelector(selector) ?? root?.ownerDocument.querySelector(selector);
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>("[data-drop-item]"))
    .map((el) => el.dataset.dropItem)
    .filter((key): key is string => Boolean(key));
}

export function createDropTargets<
  Options extends object,
  State extends { drag: DropDragState },
  Slot extends string = string,
>(context: PrimitiveContext<Options, State, Slot>, options: DropTargetsOptions<State>) {
  const ignoreSelector = options.ignoreSelector ?? DEFAULT_IGNORE_SELECTOR;
  const scopeId = context.id;
  let stopSession: (() => void) | null = null;
  let active = false;

  context.onDestroy(() => {
    stopSession?.();
  });

  function pointerdown(event: PointerEvent, el: HTMLElement, key: string): void {
    if (event.button !== 0 || event.defaultPrevented || options.disabled?.()) return;
    if (event.target instanceof Element && event.target.closest(ignoreSelector)) return;
    stopSession?.();

    const doc = el.ownerDocument;
    const win = doc.defaultView;
    let preview: DragPreview | undefined;
    let scroll: ReturnType<typeof createAutoScroll> | undefined;
    let dwellTimer: ReturnType<typeof setTimeout> | null = null;
    let dwellZone: string | null = null;
    let prevUserSelect: string | null = null;
    let lastX = event.clientX;
    let lastY = event.clientY;
    let releaseDrag: (() => void) | undefined;

    function clearDwell() {
      if (dwellTimer !== null) clearTimeout(dwellTimer);
      dwellTimer = null;
      dwellZone = null;
    }

    function updateOver(x: number, y: number) {
      const custom = options.hitTest?.();
      let next = custom ? custom(x, y, doc) : hitTestDom(x, y, doc, scopeId);
      if (next?.kind === "list" && next.target === key) next = null;
      if (next?.kind === "dwell") {
        if (dwellZone !== next.zone) {
          clearDwell();
          dwellZone = next.zone;
          const zoneName = next.zone;
          const delay = options.dwellDelay?.() ?? DEFAULT_DWELL_MS;
          dwellTimer = setTimeout(() => {
            dwellTimer = null;
            options.onDwell?.(zoneName);
          }, delay);
        }
      } else {
        clearDwell();
      }
      const current = context.store.get().drag;
      if (!current || !sameTarget(current.over, next)) {
        context.store.set({ drag: { key, over: next } } as Partial<State>);
      }
    }

    function onWindowBlur() {
      cancel();
    }

    function cleanup(stopBinding: boolean) {
      clearDwell();
      scroll?.stop();
      scroll = undefined;
      preview?.remove();
      preview = undefined;
      if (prevUserSelect !== null) {
        doc.body.style.userSelect = prevUserSelect;
        prevUserSelect = null;
      }
      win?.removeEventListener("blur", onWindowBlur);
      if (stopBinding) releaseDrag?.();
      releaseDrag = undefined;
      stopSession = null;
      if (active) {
        active = false;
        context.store.set({ drag: null } as Partial<State>);
        options.onDragChange?.(false);
      }
    }

    releaseDrag = bindDrag(el, event, {
      threshold: dragThreshold,
      cancelOnEscape: true,
      onStart: (startEvent) => {
        if (options.disabled?.()) return false;
        active = true;
        prevUserSelect = doc.body.style.userSelect;
        doc.body.style.userSelect = "none";
        win?.addEventListener("blur", onWindowBlur);
        preview = bindDragPreview(el, { x: event.clientX, y: event.clientY });
        preview.move(startEvent.clientX, startEvent.clientY);
        scroll = createAutoScroll({
          edge: 40,
          speed: 14,
          ignore: () => preview?.el,
          onScroll: () => updateOver(lastX, lastY),
        });
        context.store.set({ drag: { key, over: null } } as Partial<State>);
        options.onDragChange?.(true);
      },
      onMove: ({ x, y }) => {
        lastX = x;
        lastY = y;
        preview?.move(x, y);
        scroll?.update(x, y);
        updateOver(x, y);
      },
      onEnd: (endEvent, canceled) => {
        const over = context.store.get().drag?.over ?? null;
        const wasActive = active;
        cleanup(false);
        if (!wasActive || canceled || !over) return;
        if (over.kind === "list" && over.target && over.edge) {
          options.onDropList?.(key, over.target, over.edge, endEvent);
        } else if (over.kind === "sink") {
          options.onDropSink?.(key, over.zone, endEvent);
        }
      },
    });

    stopSession = () => cleanup(true);
  }

  // Text instead of false tells the agent bridge that cancelling with no drag is not a failure.
  function cancel(): true | string {
    const wasActive = active;
    stopSession?.();
    return wasActive || "No tab is being dragged.";
  }

  return {
    pointerdown,
    cancel,
    isDragging: () => active,
    zoneAttrs: (zone: string, kind: DropZoneKind, axis?: DropAxis) => ({
      "data-drop-zone": zone,
      "data-drop-scope": scopeId,
      "data-drop-kind": kind,
      "data-drop-axis": axis,
    }),
    itemAttrs: (key: string) => ({ "data-drop-item": key }),
  };
}

function edgeForZone(state: TabDockState, zone: string, key: string): TabDropEdge | undefined {
  const over = state.drag?.over;
  return over?.kind === "list" && over.zone === zone && over.target === key ? over.edge : undefined;
}

function keyDelta(event: KeyboardEvent, axis: DropAxis): number | null {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  if (axis === "vertical") {
    if (event.key === "ArrowUp") return -1;
    if (event.key === "ArrowDown") return 1;
    return null;
  }
  const rtl = event.currentTarget instanceof Element ? isRTL(event.currentTarget) : false;
  if (event.key === "ArrowLeft") return rtl ? 1 : -1;
  if (event.key === "ArrowRight") return rtl ? -1 : 1;
  return null;
}

export const tabDock = definePrimitive({
  name: "tab-dock",
  options: {
    items: "list",
    defaultItems: "list",
    onItemsChange: "callback",
    drawerItems: "list",
    disabled: "boolean",
    dwellDelay: "number",
    hitTest: "value",
    onReorder: "callback",
    onClose: "callback",
    onOpenRequest: "callback",
    onDragChange: "callback",
  },
  controlled: ["items"],
  live: ["drag"],
  state: (options: TabDockOptions): TabDockState => ({
    items: [...(options.items ?? options.defaultItems ?? [])],
    drawerItems: options.drawerItems,
    disabled: options.disabled ?? false,
    drag: null,
  }),
  sync: (options) => {
    const patch: Partial<TabDockState> = {
      drawerItems: options.drawerItems,
      disabled: options.disabled ?? false,
    };
    if (options.items !== undefined) patch.items = [...options.items];
    return patch;
  },
  api: (context) => {
    const change = createChange(context);
    let rootEl: HTMLElement | null = null;

    function resolveOrder(axis?: DropAxis): readonly string[] {
      const state = context.store.get();
      if (axis === "vertical") {
        if (state.drawerItems) return state.drawerItems;
        const dom = readDomItemKeys(rootEl, "drawer", context.id);
        if (state.items.length > 0) {
          if (dom.length === 0) return state.items;
          const visible = new Set(dom);
          return state.items.filter((key) => visible.has(key));
        }
        return dom;
      }
      if (state.items.length > 0) return state.items;
      return readDomItemKeys(rootEl, "strip", context.id);
    }

    function moveTo(
      key: string,
      target: string,
      edge: TabDropEdge,
      details?: { reason?: TabDockMoveReason; event?: Event },
    ): boolean {
      const state = context.store.get();
      if (state.disabled || !key || !target || key === target) return false;
      const reordered = state.items.length > 0 ? reorderList(state.items, key, target, edge) : null;
      if (state.items.length > 0 && !reordered) return false;
      const reason = details?.reason ?? "imperative";
      context.options().onReorder?.(key, target, edge, { reason, event: details?.event });
      if (reordered) change("items", reordered, { reason, event: details?.event });
      return true;
    }

    function move(
      key: string,
      delta: number,
      details?: { axis?: DropAxis; reason?: TabDockMoveReason; event?: Event },
    ): boolean {
      if (context.store.get().disabled || !delta) return false;
      const order = resolveOrder(details?.axis);
      const index = order.indexOf(key);
      if (index < 0) return false;
      const targetIndex = Math.max(0, Math.min(order.length - 1, index + delta));
      if (targetIndex === index) return false;
      const target = order[targetIndex]!;
      return moveTo(key, target, targetIndex < index ? "before" : "after", details);
    }

    function close(key: string, details?: { reason?: TabDockCloseReason; event?: Event }): boolean {
      const state = context.store.get();
      if (state.disabled || !key) return false;
      const reason = details?.reason ?? "imperative";
      context.options().onClose?.(key, { reason, event: details?.event });
      if (state.items.includes(key)) {
        change(
          "items",
          state.items.filter((entry) => entry !== key),
          { reason, event: details?.event },
        );
      }
      return true;
    }

    const dropTargets = createDropTargets(context, {
      dwellDelay: () => context.options().dwellDelay ?? DEFAULT_DWELL_MS,
      disabled: () => context.store.get().disabled,
      hitTest: () => context.options().hitTest,
      onDropList: (key, target, edge, event) => {
        moveTo(key, target, edge, { reason: "drag", event });
      },
      onDropSink: (key, _zone, event) => {
        close(key, { reason: "drag", event });
      },
      onDwell: () => {
        context.options().onOpenRequest?.({ reason: "drag-hover" });
      },
      onDragChange: (dragging) => {
        context.options().onDragChange?.(dragging);
      },
    });

    function keydown(event: KeyboardEvent, key: string, axis: DropAxis): void {
      if (event.defaultPrevented || context.store.get().disabled) return;
      if (event.target instanceof Element && event.target.closest(DEFAULT_IGNORE_SELECTOR)) return;
      if (
        event.key === "Delete" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        close(key, { reason: "keyboard", event });
        return;
      }
      const delta = keyDelta(event, axis);
      if (delta === null) return;
      event.preventDefault();
      move(key, delta, { axis, reason: "keyboard", event });
    }

    return {
      move,
      moveTo,
      close,
      cancel: dropTargets.cancel,
      items: () => context.store.get().items,
      isDragging: dropTargets.isDragging,
      pointerdown: dropTargets.pointerdown,
      keydown,
      zoneAttrs: dropTargets.zoneAttrs,
      itemAttrs: dropTargets.itemAttrs,
      bindRoot: (el: HTMLElement) => {
        rootEl = el;
        return () => {
          if (rootEl === el) rootEl = null;
        };
      },
    };
  },
  slots: (slot) => ({
    root: slot({
      attrs: (state) => ({
        "data-disabled": state.disabled ? "" : undefined,
      }),
      live: live((state) => ({
        "data-dragging": state.drag ? "" : undefined,
      })),
      bind: (el, { api }) => api.bindRoot(el),
    }),
    strip: slot({
      attrs: (_state, { api }) => api.zoneAttrs("strip", "list", "horizontal"),
    }),
    tab: slot<{ value: string }>({
      props: { value: "key" },
      attrs: (state, { api, key }) => ({
        ...api.itemAttrs(key),
        style: state.disabled ? undefined : "touch-action:none",
      }),
      live: live((state, { key }) => ({
        "data-dragging": state.drag?.key === key ? "" : undefined,
        "data-drop-edge": edgeForZone(state, "strip", key),
      })),
      on: {
        pointerdown: (event, { el, api, key }) => {
          if (el) api.pointerdown(event, el, key);
        },
        keydown: (event, { api, key }) => api.keydown(event, key, "horizontal"),
      },
    }),
    "drawer-trigger": slot({
      attrs: (_state, { api }) => api.zoneAttrs("drawer-trigger", "dwell"),
      live: live((state) => ({
        "data-drop-target":
          state.drag?.over?.kind === "dwell" && state.drag.over.zone === "drawer-trigger"
            ? ""
            : undefined,
      })),
    }),
    drawer: slot({
      attrs: (_state, { api }) => api.zoneAttrs("drawer", "list", "vertical"),
    }),
    row: slot<{ value: string }>({
      props: { value: "key" },
      attrs: (state, { api, key }) => ({
        ...api.itemAttrs(key),
        style: state.disabled ? undefined : "touch-action:none",
      }),
      live: live((state, { key }) => ({
        "data-dragging": state.drag?.key === key ? "" : undefined,
        "data-drop-edge": edgeForZone(state, "drawer", key),
      })),
      on: {
        pointerdown: (event, { el, api, key }) => {
          if (el) api.pointerdown(event, el, key);
        },
        keydown: (event, { api, key }) => api.keydown(event, key, "vertical"),
      },
    }),
    trash: slot({
      attrs: (_state, { api }) => api.zoneAttrs("trash", "sink"),
      live: live((state) => ({
        "data-drop-target":
          state.drag?.over?.kind === "sink" && state.drag.over.zone === "trash" ? "" : undefined,
      })),
    }),
  }),
  agent: {
    actions: ["move", "moveTo", "close", "cancel"],
    items: (api) => api.items().map((value: string) => ({ value, label: value })),
  },
});
