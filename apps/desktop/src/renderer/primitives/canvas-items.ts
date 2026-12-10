import {
  createChange,
  createInlineEdit,
  createMove,
  createResize,
  createSelection,
  css,
  definePrimitive,
  live,
  type ChangeDetails,
  type InlineEditReason,
  type MoveDraft,
  type MovePoint,
  type MoveReason,
  type ResizeBox,
  type ResizeDraft,
  type ResizeHandle,
  type ResizeReason,
  type SnapGuide,
} from "@ui-sdk/core";

export type CanvasFrame = ResizeBox;
export type CanvasFramePatch = Partial<CanvasFrame>;
export type CanvasCommitKind = "move" | "resize" | "draw";
export type CanvasResizeEdge = Exclude<ResizeHandle, "move">;
export type CanvasFrameChangeReason = MoveReason | ResizeReason;
export type CanvasSelectionReason =
  | "item-press"
  | "select-all"
  | "pointer"
  | "keyboard"
  | "imperative";

export type CanvasCommitDetails = {
  kind: CanvasCommitKind;
  keys: string[];
  handle?: ResizeHandle;
  reason: CanvasFrameChangeReason;
  event?: Event;
};

export type CanvasItemsDraft =
  | { kind: "move"; draft: MoveDraft; guides: SnapGuide[] }
  | { kind: "resize" | "draw"; draft: ResizeDraft; guides: SnapGuide[] };

export type CanvasSnapMove = (
  offset: { dx: number; dy: number },
  details: {
    keys: string[];
    frames: Record<string, CanvasFrame>;
    zoom: number;
    event: PointerEvent;
  },
) => { dx: number; dy: number; guides?: SnapGuide[] };

export type CanvasSnapResize = (
  box: CanvasFrame,
  details: {
    key: string;
    handle: ResizeHandle;
    kind: "resize" | "draw";
    frames: Record<string, CanvasFrame>;
    zoom: number;
    event: PointerEvent;
  },
) => CanvasFrame & { guides?: SnapGuide[] };

export type CanvasItemsOptions = {
  frames?: Record<string, CanvasFrame>;
  defaultFrames?: Record<string, CanvasFrame>;
  onFramesChange?: (
    frames: Record<string, CanvasFrame>,
    details: ChangeDetails<CanvasFrameChangeReason>,
  ) => void;
  selected?: readonly string[];
  defaultSelected?: readonly string[];
  onSelectedChange?: (selected: string[], details: ChangeDetails<CanvasSelectionReason>) => void;
  onCommit?: (patches: Record<string, CanvasFramePatch>, details: CanvasCommitDetails) => void;
  onDraftChange?: (draft: CanvasItemsDraft | null, details: { event: PointerEvent }) => void;
  titles?: Record<string, string>;
  getTitle?: (key: string) => string;
  onRename?: (
    key: string,
    text: string,
    details: { reason: InlineEditReason; event?: Event },
  ) => boolean | void;
  onOpen?: (key: string, event?: Event) => void;
  order?: readonly string[];
  multiple?: boolean;
  editable?: boolean;
  disabled?: boolean;
  isItemDisabled?: (key: string) => boolean;
  group?: (key: string) => string[];
  zoom?: number;
  nudgeStep?: number;
  largeNudgeStep?: number;
  nudgeWithPlainArrows?: boolean;
  min?: { width: number; height: number } | ((key: string) => { width: number; height: number });
  max?:
    | { width: number; height: number }
    | ((key: string) => { width: number; height: number } | undefined);
  minDrawSize?: { width: number; height: number };
  bounds?: (
    key: string,
  ) => { left: number; top: number; right: number; bottom: number } | undefined;
  handles?: readonly CanvasResizeEdge[] | ((key: string) => readonly CanvasResizeEdge[]);
  snapMove?: CanvasSnapMove;
  snapResize?: CanvasSnapResize;
  free?: (event: PointerEvent) => boolean;
  label?: (key: string) => string | undefined;
  onUndo?: (event?: Event) => void;
  onRedo?: (event?: Event) => void;
  canUndo?: boolean;
  canRedo?: boolean;
};

export type CanvasItemsState = {
  frames: Record<string, CanvasFrame>;
  selected: string[];
  editing: string | null;
  moveDraft: MoveDraft | null;
  resizeDraft: ResizeDraft | null;
  editable: boolean;
  disabled: boolean;
  multiple: boolean;
  zoom: number;
  handles: readonly CanvasResizeEdge[] | ((key: string) => readonly CanvasResizeEdge[]);
  canUndo: boolean;
  canRedo: boolean;
};

const ALL_HANDLES: readonly CanvasResizeEdge[] = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];
const DEFAULT_MIN_DRAW = { width: 20, height: 20 };
const ARROW_VECTORS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};
const ITEM_IGNORE_DRAG = "input, textarea, [contenteditable], [data-resize-handle]";

const defaultFree = (event: PointerEvent) => event.ctrlKey || event.metaKey;

function isTextTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

function isIgnoredForItemDrag(target: EventTarget | null, itemEl: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const match = target.closest(ITEM_IGNORE_DRAG);
  return match !== null && match !== itemEl && itemEl.contains(match);
}

function changedResizeFields(
  before: CanvasFrame,
  after: CanvasFrame,
  handle?: ResizeHandle,
): CanvasFramePatch | undefined {
  const west = handle ? handle.includes("w") : after.x !== before.x;
  const north = handle ? handle.includes("n") : after.y !== before.y;
  const xChanged = west && after.x !== before.x;
  const yChanged = north && after.y !== before.y;
  const sizeChanged = after.width !== before.width || after.height !== before.height;
  if (!sizeChanged && !xChanged && !yChanged) return undefined;
  return {
    width: after.width,
    height: after.height,
    ...(xChanged ? { x: after.x } : {}),
    ...(yChanged ? { y: after.y } : {}),
  };
}

export function changedCanvasFields(
  before: CanvasFrame | undefined,
  after: CanvasFrame,
  kind: CanvasCommitKind,
  handle?: ResizeHandle,
): CanvasFramePatch | undefined {
  if (kind === "draw" || !before) {
    return { x: after.x, y: after.y, width: after.width, height: after.height };
  }
  if (kind === "move" || handle === "move") {
    return after.x !== before.x || after.y !== before.y ? { x: after.x, y: after.y } : undefined;
  }
  return changedResizeFields(before, after, handle);
}

function guideAxis(guide: SnapGuide): "x" | "y" {
  return Math.abs(guide.x2 - guide.x1) <= Math.abs(guide.y2 - guide.y1) ? "x" : "y";
}

function frameAt(state: CanvasItemsState, key: string): CanvasFrame | undefined {
  if (state.resizeDraft?.key === key) return state.resizeDraft.box;
  const base = state.frames[key];
  if (!base) return undefined;
  if (state.moveDraft && state.moveDraft.keys.includes(key)) {
    return {
      x: base.x + state.moveDraft.dx,
      y: base.y + state.moveDraft.dy,
      width: base.width,
      height: base.height,
    };
  }
  return base;
}

function formatFrameStyle(
  frame: CanvasFrame | undefined,
  interactive: boolean,
  moveOffset?: { dx: number; dy: number },
): string | undefined {
  if (!frame) return undefined;
  return css({
    position: "absolute",
    left: `${frame.x}px`,
    top: `${frame.y}px`,
    width: `${frame.width}px`,
    height: `${frame.height}px`,
    "touch-action": interactive ? "none" : undefined,
    "--move-x": moveOffset ? `${moveOffset.dx}px` : undefined,
    "--move-y": moveOffset ? `${moveOffset.dy}px` : undefined,
  });
}

function activeGuides(state: CanvasItemsState): readonly SnapGuide[] {
  return state.moveDraft?.guides ?? state.resizeDraft?.guides ?? [];
}

function resolveHandleDelta(
  key: string,
  step: number,
  handle: ResizeHandle,
): [number, number] | null {
  const vector = ARROW_VECTORS[key];
  if (!vector) return null;
  const [vx, vy] = vector;
  const okX = vx !== 0 && (handle === "move" || handle.includes("e") || handle.includes("w"));
  const okY = vy !== 0 && (handle === "move" || handle.includes("n") || handle.includes("s"));
  return okX || okY ? [vx * step, vy * step] : null;
}

function isHandleAllowed(
  handles: readonly CanvasResizeEdge[] | ((key: string) => readonly CanvasResizeEdge[]),
  key: string,
  handle: ResizeHandle,
): boolean {
  if (handle === "move") return false;
  const list = typeof handles === "function" ? handles(key) : handles;
  return list.includes(handle);
}

function collectResizePatches(
  before: Record<string, CanvasFrame>,
  nextBoxes: Record<string, CanvasFrame>,
  handle: ResizeHandle | undefined,
  minDraw: { width: number; height: number },
): { patches: Record<string, CanvasFramePatch>; keys: string[]; kind: CanvasCommitKind } | null {
  const patches: Record<string, CanvasFramePatch> = {};
  const keys: string[] = [];
  let kind: CanvasCommitKind = "resize";
  for (const [id, nextBox] of Object.entries(nextBoxes)) {
    const prev = before[id];
    if (!prev) {
      if (nextBox.width < minDraw.width || nextBox.height < minDraw.height) return null;
      kind = "draw";
      patches[id] = { x: nextBox.x, y: nextBox.y, width: nextBox.width, height: nextBox.height };
      keys.push(id);
      continue;
    }
    const patch = changedCanvasFields(prev, nextBox, "resize", handle);
    if (patch) {
      patches[id] = patch;
      keys.push(id);
    }
  }
  return keys.length ? { patches, keys, kind } : null;
}

const hasNoModifiers = (event: KeyboardEvent) =>
  !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;

function optionFields(options: CanvasItemsOptions) {
  return {
    editable: options.editable ?? true,
    disabled: options.disabled ?? false,
    multiple: options.multiple ?? true,
    zoom: options.zoom ?? 1,
    handles: options.handles ?? ALL_HANDLES,
    canUndo: options.canUndo ?? Boolean(options.onUndo),
    canRedo: options.canRedo ?? Boolean(options.onRedo),
  };
}

export const canvasItems = definePrimitive({
  name: "canvas-items",
  options: {
    frames: "value",
    defaultFrames: "value",
    onFramesChange: "callback",
    selected: "value",
    defaultSelected: "value",
    onSelectedChange: "callback",
    onCommit: "callback",
    onDraftChange: "callback",
    titles: "value",
    getTitle: "value",
    onRename: "action",
    onOpen: "callback",
    order: "value",
    multiple: "boolean",
    editable: "boolean",
    disabled: "boolean",
    isItemDisabled: "value",
    group: "value",
    zoom: "number",
    nudgeStep: "number",
    largeNudgeStep: "number",
    nudgeWithPlainArrows: "boolean",
    min: "value",
    max: "value",
    minDrawSize: "value",
    bounds: "value",
    handles: "value",
    snapMove: "value",
    snapResize: "value",
    free: "value",
    label: "value",
    onUndo: "callback",
    onRedo: "callback",
    canUndo: "boolean",
    canRedo: "boolean",
  },
  controlled: ["frames", "selected"],
  live: ["moveDraft", "resizeDraft"],
  state: (options: CanvasItemsOptions): CanvasItemsState => ({
    frames: options.frames ?? options.defaultFrames ?? {},
    selected: [...(options.selected ?? options.defaultSelected ?? [])],
    editing: null,
    moveDraft: null,
    resizeDraft: null,
    ...optionFields(options),
  }),
  sync: (options) => {
    const patch: Partial<CanvasItemsState> = optionFields(options);
    if (options.frames !== undefined) patch.frames = options.frames;
    if (options.selected !== undefined) patch.selected = [...options.selected];
    return patch;
  },
  api: (context) => {
    const change = createChange(context);
    let activeResizeHandle: ResizeHandle | undefined;
    let drawingKey: string | null = null;
    let boundInputEl: HTMLInputElement | HTMLTextAreaElement | null = null;
    let optimisticBaseFrames: Record<string, CanvasFrame> | undefined;

    context.onOptions((next, synced) => {
      if (!synced || next.frames === undefined) {
        optimisticBaseFrames = undefined;
        return;
      }
      // Keep the optimistic drop position if the host re-renders with the same snapshot reference before IPC resolves.
      if (optimisticBaseFrames !== undefined && next.frames === optimisticBaseFrames) {
        delete synced.frames;
      } else {
        optimisticBaseFrames = undefined;
      }
    });

    const isFree = (event: PointerEvent) => (context.options().free ?? defaultFree)(event);

    const isItemLocked = (key: string) => {
      const state = context.store.get();
      return state.disabled || !state.editable || Boolean(context.options().isItemDisabled?.(key));
    };

    const titleOf = (key: string) => {
      const opts = context.options();
      if (opts.getTitle) return opts.getTitle(key);
      return opts.titles?.[key] ?? "";
    };

    const labelOf = (key: string) => {
      const opts = context.options();
      return opts.label?.(key) ?? (titleOf(key) || key);
    };

    const orderOf = () => {
      const opts = context.options();
      return opts.order ?? Object.keys(context.store.get().frames);
    };

    const groupOf = (key: string) => {
      const custom = context.options().group;
      if (custom) return custom(key);
      const selected = context.store.get().selected;
      return selected.includes(key) ? selected : [key];
    };

    const minOf = (key: string) => {
      // Let surfacePointerdown report the actual dragged size so set can reject draws below minDrawSize.
      if (drawingKey === key && !context.store.get().frames[key]) {
        return { width: 1, height: 1 };
      }
      const min = context.options().min;
      if (!min) return { width: 1, height: 1 };
      return typeof min === "function" ? min(key) : min;
    };

    const maxOf = (key: string) => {
      const max = context.options().max;
      if (!max) return undefined;
      return typeof max === "function" ? max(key) : max;
    };

    const stepSize = (shift: boolean) => {
      const base = context.options().nudgeStep ?? 10;
      return shift ? (context.options().largeNudgeStep ?? base * 5) : base;
    };

    function commitFrames(
      merged: Record<string, CanvasFrame>,
      patches: Record<string, CanvasFramePatch>,
      details: CanvasCommitDetails,
    ): boolean {
      const accepted = change("frames", merged, { reason: details.reason, event: details.event });
      if (!accepted) return false;
      const controlledFrames = context.options().frames;
      if (controlledFrames !== undefined) {
        optimisticBaseFrames = controlledFrames;
      }
      if (context.store.get().frames !== merged) {
        context.store.set({ frames: merged });
      }
      context.options().onCommit?.(patches, details);
      return true;
    }

    const selection = createSelection(context, {
      key: "selected",
      set: (value, details) => change("selected", value, details),
      order: orderOf,
      multiple: () => context.store.get().multiple,
      selectable: () => !context.store.get().disabled,
    });

    const move = createMove<CanvasItemsState>(context, {
      key: "frames",
      draft: "moveDraft",
      set: (points: Record<string, MovePoint>, details) => {
        const before = context.store.get().frames;
        const merged: Record<string, CanvasFrame> = {};
        const patches: Record<string, CanvasFramePatch> = {};
        const keys: string[] = [];
        for (const [id, prev] of Object.entries(before)) {
          const point = points[id];
          const nextFrame: CanvasFrame = point ? { ...prev, x: point.x, y: point.y } : prev;
          merged[id] = nextFrame;
          const patch = changedCanvasFields(prev, nextFrame, "move");
          if (patch) {
            patches[id] = patch;
            keys.push(id);
          }
        }
        if (!keys.length) return false;
        return commitFrames(merged, patches, {
          kind: "move",
          keys,
          reason: details.reason,
          event: details.event,
        });
      },
      group: groupOf,
      step: () => 1,
      largeStep: () => 10,
      scale: () => context.store.get().zoom,
      bounds: (key) => {
        const area = context.options().bounds?.(key);
        const frame = context.store.get().frames[key];
        if (!area || !frame) return undefined;
        return {
          minX: area.left,
          minY: area.top,
          maxX: Math.max(area.left, area.right - frame.width),
          maxY: Math.max(area.top, area.bottom - frame.height),
        };
      },
      snap: (offset, details) => {
        const snapMove = context.options().snapMove;
        if (!snapMove || isFree(details.event)) return { dx: offset.dx, dy: offset.dy, guides: [] };
        return snapMove(offset, {
          keys: details.keys,
          frames: context.store.get().frames,
          zoom: context.store.get().zoom,
          event: details.event,
        });
      },
      onDraftChange: (draft, details) => {
        context
          .options()
          .onDraftChange?.(
            draft ? { kind: "move", draft, guides: draft.guides ?? [] } : null,
            details,
          );
      },
      disabled: isItemLocked,
      label: labelOf,
    });

    const resize = createResize<CanvasItemsState>(context, {
      boxes: (state) => state.frames,
      draft: "resizeDraft",
      set: (nextBoxes, details) => {
        const before = context.store.get().frames;
        const handle = activeResizeHandle;
        activeResizeHandle = undefined;
        drawingKey = null;
        const collected = collectResizePatches(
          before,
          nextBoxes,
          handle,
          context.options().minDrawSize ?? DEFAULT_MIN_DRAW,
        );
        if (!collected) return false;
        const merged: Record<string, CanvasFrame> = { ...before };
        for (const key of collected.keys) merged[key] = nextBoxes[key];
        return commitFrames(merged, collected.patches, {
          kind: collected.kind,
          keys: collected.keys,
          handle: collected.kind === "resize" ? handle : undefined,
          reason: details.reason,
          event: details.event,
        });
      },
      min: minOf,
      max: maxOf,
      bounds: (key) => context.options().bounds?.(key),
      step: () => 1,
      largeStep: () => 10,
      scale: () => context.store.get().zoom,
      snap: (box, details) => {
        const snapResize = context.options().snapResize;
        if (!snapResize || isFree(details.event)) return { ...box, guides: [] };
        const kind: "resize" | "draw" =
          drawingKey === details.key || !context.store.get().frames[details.key]
            ? "draw"
            : "resize";
        return snapResize(box, {
          key: details.key,
          handle: details.handle,
          kind,
          frames: context.store.get().frames,
          zoom: context.store.get().zoom,
          event: details.event,
        });
      },
      onDraftChange: (draft, details) => {
        if (draft) activeResizeHandle = draft.handle;
        const kind: "resize" | "draw" =
          draft && (drawingKey === draft.key || !context.store.get().frames[draft.key])
            ? "draw"
            : "resize";
        context
          .options()
          .onDraftChange?.(draft ? { kind, draft, guides: draft.guides ?? [] } : null, details);
      },
      disabled: isItemLocked,
      label: labelOf,
    });

    const edit = createInlineEdit<CanvasItemsState>(context, {
      key: "editing",
      value: titleOf,
      commit: (id, text, details) => {
        const result = context.options().onRename?.(id, text, details);
        return result !== false;
      },
      disabled: isItemLocked,
    });

    function select(key: string, options?: { additive?: boolean; event?: Event }): boolean {
      const state = context.store.get();
      if (state.disabled || !state.frames[key]) return false;
      const why = {
        reason: (options?.event ? "item-press" : "imperative") as CanvasSelectionReason,
        event: options?.event,
      };
      if (options?.additive && state.multiple) {
        selection.toggle(key, why);
      } else {
        selection.choose(key, why);
      }
      return true;
    }

    function clearSelection(details?: { reason?: CanvasSelectionReason; event?: Event }): boolean {
      if (context.store.get().selected.length === 0) return false;
      return change("selected", [], {
        reason: details?.reason ?? "imperative",
        event: details?.event,
      });
    }

    function moveBy(
      keys: string | string[],
      dx: number,
      dy: number,
      details?: { reason?: MoveReason; event?: Event },
    ): boolean {
      const list = Array.isArray(keys) ? keys : [keys];
      return move.moveBy(list, dx, dy, {
        reason: details?.reason ?? "imperative",
        event: details?.event,
      });
    }

    function resizeTo(
      key: string,
      box: CanvasFrame,
      details?: { reason?: ResizeReason; event?: Event },
    ): boolean {
      activeResizeHandle = undefined;
      return resize.resizeTo(key, box, {
        reason: details?.reason ?? "imperative",
        event: details?.event,
      });
    }

    function resizeBy(
      key: string,
      handle: ResizeHandle,
      dx: number,
      dy: number,
      details?: { reason?: ResizeReason; event?: Event },
    ): boolean {
      if (isItemLocked(key)) return false;
      activeResizeHandle = handle;
      return resize.resizeBy(key, handle, dx, dy, {
        reason: details?.reason ?? "imperative",
        event: details?.event,
      });
    }

    function startDraw(
      event: PointerEvent,
      id: string,
      at: { x: number; y: number },
      surfaceEl: HTMLElement,
    ): void {
      const state = context.store.get();
      if (state.disabled || !state.editable || event.defaultPrevented) return;
      if (event.button !== 0 || !event.isPrimary) return;
      drawingKey = id;
      activeResizeHandle = "se";
      resize.surfacePointerdown(event, id, at, surfaceEl);
    }

    function startEdit(
      key: string,
      details?: { reason?: InlineEditReason; event?: Event; text?: string },
    ): boolean {
      if (isItemLocked(key) || !context.store.get().frames[key]) return false;
      return edit.start(key, {
        reason: details?.reason ?? "imperative",
        event: details?.event,
        text: details?.text,
      });
    }

    function commitEdit(
      text?: string,
      details?: { reason?: InlineEditReason; event?: Event },
    ): boolean {
      const editingId = context.store.get().editing;
      if (!editingId) return false;
      const reason = details?.reason ?? "imperative";
      if (text === undefined) return edit.end(reason, details?.event);
      if (boundInputEl) {
        boundInputEl.value = text;
        return edit.end(reason, details?.event);
      }
      if (
        context.options().onRename?.(editingId, text, { reason, event: details?.event }) === false
      ) {
        return false;
      }
      context.store.set({ editing: null });
      return true;
    }

    function cancelEdit(): void {
      edit.cancel();
    }

    function undo(event?: Event): boolean {
      const state = context.store.get();
      const onUndo = context.options().onUndo;
      if (state.disabled || !state.editable || !state.canUndo || !onUndo) return false;
      onUndo(event);
      return true;
    }

    function redo(event?: Event): boolean {
      const state = context.store.get();
      const onRedo = context.options().onRedo;
      if (state.disabled || !state.editable || !state.canRedo || !onRedo) return false;
      onRedo(event);
      return true;
    }

    function handleCommandKey(event: KeyboardEvent, multiple: boolean): void {
      const lower = event.key.toLowerCase();
      if (lower === "z" || lower === "y") {
        const ran = lower === "y" || event.shiftKey ? redo(event) : undo(event);
        if (ran) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (lower === "a" && multiple) {
        event.preventDefault();
        selection.toggleAll({ reason: "select-all", event });
      }
    }

    function handleRootKeyDown(event: KeyboardEvent): void {
      const state = context.store.get();
      if (state.disabled || state.editing !== null || isTextTarget(event.target)) return;
      if (event.metaKey || event.ctrlKey) handleCommandKey(event, state.multiple);
    }

    function handleItemPointerDown(event: PointerEvent, key: string, el: HTMLElement): void {
      const state = context.store.get();
      if (state.disabled || event.defaultPrevented || event.button !== 0 || !event.isPrimary)
        return;
      if (isIgnoredForItemDrag(event.target, el)) return;
      event.stopPropagation();
      if (event.shiftKey && state.multiple) {
        selection.toggle(key, { reason: "item-press", event });
      } else if (!selection.isSelected(key)) {
        selection.choose(key, { reason: "item-press", event });
      }
      if (!isItemLocked(key)) {
        move.pointerdown(event, key, el);
      }
    }

    function handleItemArrowKey(event: KeyboardEvent, key: string): void {
      const vector = ARROW_VECTORS[event.key];
      if (!vector || event.ctrlKey || event.metaKey) return;
      const plainArrows = Boolean(context.options().nudgeWithPlainArrows);
      if ((!event.altKey && !plainArrows) || isItemLocked(key)) return;
      const keys = groupOf(key).filter((id) => !isItemLocked(id));
      if (!keys.length) return;
      const step = stepSize(event.shiftKey);
      event.preventDefault();
      event.stopPropagation();
      move.moveBy(keys, vector[0] * step, vector[1] * step, { reason: "move-key", event });
    }

    function handleItemKeyDown(event: KeyboardEvent, key: string, el: HTMLElement): void {
      if (context.store.get().disabled || event.target !== el || event.defaultPrevented) return;
      if (event.key === "F2" && hasNoModifiers(event)) {
        if (startEdit(key, { reason: "edit-key", event })) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (event.key === "Enter" && hasNoModifiers(event)) {
        const onOpen = context.options().onOpen;
        if (onOpen) {
          event.preventDefault();
          onOpen(key, event);
        }
        return;
      }
      handleItemArrowKey(event, key);
    }

    function handleHandleKeyDown(event: KeyboardEvent, box: string, handle: ResizeHandle): void {
      if (isItemLocked(box) || event.altKey || event.ctrlKey || event.metaKey) return;
      const delta = resolveHandleDelta(event.key, stepSize(event.shiftKey), handle);
      if (!delta) return;
      event.preventDefault();
      event.stopPropagation();
      resizeBy(box, handle, delta[0], delta[1], { reason: "resize-key", event });
    }

    function draftOf(state = context.store.get()): CanvasItemsDraft | null {
      if (state.moveDraft) {
        return { kind: "move", draft: state.moveDraft, guides: state.moveDraft.guides ?? [] };
      }
      if (state.resizeDraft) {
        const kind: "resize" | "draw" =
          drawingKey === state.resizeDraft.key || !state.frames[state.resizeDraft.key]
            ? "draw"
            : "resize";
        return { kind, draft: state.resizeDraft, guides: state.resizeDraft.guides ?? [] };
      }
      return null;
    }

    function bindTitleInput(el: HTMLElement): () => void {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
        return () => {};
      }
      boundInputEl = el;
      const cleanup = edit.bindInput(el);
      return () => {
        cleanup();
        if (boundInputEl === el) boundInputEl = null;
      };
    }

    return {
      select,
      clearSelection,
      moveBy,
      resizeTo,
      resizeBy,
      startDraw,
      startEdit,
      commitEdit,
      cancelEdit,
      undo,
      redo,
      frame: (state: CanvasItemsState, key: string) => frameAt(state, key),
      draft: draftOf,
      guides: (state = context.store.get()) => activeGuides(state),
      itemEntries: () => orderOf().map((key) => ({ value: key, label: labelOf(key) })),
      selection,
      move,
      resize,
      edit,
      handleRootKeyDown,
      handleItemPointerDown,
      handleItemKeyDown,
      handleHandleKeyDown,
      bindTitleInput,
      startHandlePointerDown: (
        event: PointerEvent,
        box: string,
        handle: ResizeHandle,
        el: HTMLElement,
      ) => {
        if (isItemLocked(box) || event.defaultPrevented || event.button !== 0 || !event.isPrimary)
          return;
        event.stopPropagation();
        activeResizeHandle = handle;
        resize.pointerdown(event, box, handle, el);
      },
    };
  },
  slots: (slot) => ({
    root: slot({
      attrs: (state) => ({
        "data-editable": state.editable ? "" : undefined,
        "data-disabled": state.disabled ? "" : undefined,
      }),
      live: live((state) => ({
        "data-dragging": state.moveDraft ? "" : undefined,
        "data-resizing": state.resizeDraft ? state.resizeDraft.handle : undefined,
      })),
      on: {
        pointerdown: (event, { el, api, store }) => {
          if (event.target === el && !event.shiftKey && !store.get().disabled) {
            api.clearSelection({ reason: "pointer", event });
          }
        },
        keydown: (event, { api }) => api.handleRootKeyDown(event),
      },
    }),
    item: slot<{ value: string }>({
      props: { value: "key" },
      attrs: (state, { key }) => ({
        tabindex: state.disabled ? undefined : "0",
        "data-selected": state.selected.includes(key) ? "" : undefined,
        "data-editing": state.editing === key ? "" : undefined,
        style: formatFrameStyle(state.frames[key], state.editable && !state.disabled),
      }),
      live: live((state, { api, key }) => {
        const moving = api.move.dragging(state, key);
        const resizing = api.resize.dragging(state, key);
        return {
          "data-dragging": moving ? "" : undefined,
          "data-resizing": resizing ?? undefined,
          style: formatFrameStyle(
            frameAt(state, key),
            state.editable && !state.disabled,
            moving && state.moveDraft
              ? { dx: state.moveDraft.dx, dy: state.moveDraft.dy }
              : undefined,
          ),
        };
      }),
      on: {
        pointerdown: (event, { el, api, key }) => el && api.handleItemPointerDown(event, key, el),
        keydown: (event, { el, api, key }) => el && api.handleItemKeyDown(event, key, el),
        dblclick: (event, { el, api, key }) => {
          if (!el || isIgnoredForItemDrag(event.target, el)) return;
          api.edit.dblclick(event, key);
        },
      },
    }),
    handle: slot<{ id?: string; box: string; handle: CanvasResizeEdge }>({
      props: { id: "id", box: "string", handle: "string" },
      present: (state, { props }) =>
        state.editable &&
        !state.disabled &&
        isHandleAllowed(state.handles, props.box, props.handle),
      attrs: (state, { props, api }) => ({
        type: "button",
        tabindex: "0",
        "aria-disabled": state.disabled || !state.editable ? "true" : undefined,
        ...api.resize.handleAttrs(props.handle),
      }),
      on: {
        pointerdown: (event, { el, api, props }) =>
          el && api.startHandlePointerDown(event, props.box, props.handle, el),
        keydown: (event, { api, props }) => api.handleHandleKeyDown(event, props.box, props.handle),
      },
    }),
    guide: slot<{ id?: string; axis: "x" | "y"; index: number }>({
      props: { id: "id", axis: "string", index: "number" },
      attrs: (_state, { props }) => ({
        "aria-hidden": "true",
        "data-guide": props.axis,
        "data-axis": props.axis,
      }),
      live: live((state, { props }) => {
        const matching = activeGuides(state).filter((entry) => guideAxis(entry) === props.axis);
        const line = matching[props.index];
        if (!line) return { hidden: "", "data-active": undefined, style: undefined };
        const style =
          props.axis === "x"
            ? css({
                position: "absolute",
                left: `${line.x1}px`,
                top: `${Math.min(line.y1, line.y2)}px`,
                height: `${Math.max(1, Math.abs(line.y2 - line.y1))}px`,
              })
            : css({
                position: "absolute",
                top: `${line.y1}px`,
                left: `${Math.min(line.x1, line.x2)}px`,
                width: `${Math.max(1, Math.abs(line.x2 - line.x1))}px`,
              });
        return { hidden: undefined, "data-active": "", style };
      }),
    }),
    "title-input": slot<{ id?: string; box: string }>({
      props: { id: "id", box: "string" },
      present: (state, { props }) => state.editing === props.box,
      attrs: () => ({ "aria-label": "Item title" }),
      on: {
        pointerdown: (event) => event.stopPropagation(),
        keydown: (event, { api }) => {
          event.stopPropagation();
          api.edit.inputKeydown(event);
        },
        focusout: (event, { api }) => {
          if (!api.edit.end("focus-out", event)) api.edit.cancel();
        },
      },
      bind: (el, { api }) => api.bindTitleInput(el as HTMLInputElement | HTMLTextAreaElement),
    }),
  }),
  agent: {
    actions: [
      "select",
      "clearSelection",
      "moveBy",
      "resizeTo",
      "startEdit",
      "commitEdit",
      "cancelEdit",
    ],
    items: (api) => api.itemEntries(),
  },
});
