import {
  createChange,
  createController,
  createRovingFocus,
  createTypeahead,
  createVirtualizer,
  css,
  definePrimitive,
  idPart,
  isRTL,
  isTypeaheadKey,
  live,
  selects,
  type ChangeDetails,
  type PrimitiveContext,
  type SlotFactory,
  type VirtualAlign,
  type VirtualItem,
} from "@ui-sdk/core";

export const DEFAULT_ROW_HEIGHT = 26;
export const DEFAULT_OVERSCAN = 12;
export const DEFAULT_SSR_COUNT = 30;
const FALLBACK_VIEWPORT_HEIGHT = 400;

export type VirtualTreeRow = {
  key: string;
  label: string;
  level: number;
  expandable?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  setSize?: number;
  posInSet?: number;
  placeholder?: boolean;
};

/** Non-path sentinel for highlighting the tree root as a drop target without colliding with a folder named "root". */
export const VIRTUAL_TREE_ROOT = "\0root";

export type VirtualTreeDropTarget = typeof VIRTUAL_TREE_ROOT | (string & {}) | null;

export type VirtualTreeReason =
  | "item-press"
  | "list-navigation"
  | "typeahead"
  | "imperative"
  | "reset";

export type VirtualTreeChangeDetails = {
  reason?: VirtualTreeReason;
  event?: Event;
};

export type VirtualTreeRevealOptions = {
  align?: VirtualAlign;
  focus?: boolean;
};

export type VirtualTreeOptions = {
  rows: readonly VirtualTreeRow[];
  rowHeight?: number;
  overscan?: number;
  ssrCount?: number;
  selected?: string | null;
  defaultSelected?: string | null;
  onSelectedChange?: (selected: string | null, details: ChangeDetails<VirtualTreeReason>) => void;
  expanded?: readonly string[];
  defaultExpanded?: readonly string[];
  onExpandedChange?: (expanded: string[], details: ChangeDetails<VirtualTreeReason>) => void;
  expandOnActivate?: boolean;
  loop?: boolean;
  disabled?: boolean;
  onToggle?: (
    key: string,
    open: boolean,
    details: { reason: VirtualTreeReason; event?: Event },
  ) => void;
  onSelect?: (key: string, details: { reason: VirtualTreeReason; event?: Event }) => void;
  onActivate?: (key: string, details: { reason: VirtualTreeReason; event?: Event }) => void;
  onFocusChange?: (
    key: string | null,
    details: { reason: VirtualTreeReason; event?: Event },
  ) => void;
  controller?: VirtualTreeController;
};

export type VirtualTreeState = {
  rows: readonly VirtualTreeRow[];
  rowHeight: number;
  overscan: number;
  ssrCount: number;
  selected: string | null;
  expanded: string[];
  focused: string | null;
  dropTarget: VirtualTreeDropTarget;
  expandOnActivate: boolean;
  loop: boolean;
  disabled: boolean;
  virtualVersion: number;
};

export type VirtualTreeViewportState = {
  items: readonly VirtualItem[];
  totalSize: number;
  viewportHeight: number;
};

export type VirtualTreeItemProps = {
  value: string;
  index?: number;
  start?: number;
};

export type VirtualTreeItemState = {
  row: VirtualTreeRow | undefined;
  index: number;
  level: number;
  expandable: boolean;
  expanded: boolean;
  selected: boolean;
  focused: boolean;
  disabled: boolean;
  placeholder: boolean;
};

export type CreateVirtualTreeConfig = {
  itemSlot?: string;
};

const TREE_HANDLED_KEYS = [
  "ArrowDown",
  "ArrowUp",
  "ArrowRight",
  "ArrowLeft",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Enter",
  " ",
  "typeahead",
] as const;

const eventForReason = (reason: VirtualTreeReason, event?: Event): Event | undefined =>
  reason === "imperative" || reason === "reset" ? undefined : event;

const normalizePositiveInt = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;

const normalizeNonNegativeInt = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : fallback;

function isTextTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

export function isRowSkipped(row: VirtualTreeRow): boolean {
  return Boolean(row.disabled) || (Boolean(row.placeholder) && row.disabled !== false);
}

export function isRowExpanded(
  state: Pick<VirtualTreeState, "expanded">,
  row: VirtualTreeRow,
): boolean {
  if (!row.expandable) return false;
  return row.expanded !== undefined ? row.expanded : state.expanded.includes(row.key);
}

function computeHiddenKeys(
  rows: readonly VirtualTreeRow[],
  expanded: readonly string[],
): ReadonlySet<string> | null {
  const expandedSet = new Set(expanded);
  let collapsedDepth = Infinity;
  let hidden: Set<string> | null = null;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.level > collapsedDepth) {
      hidden ??= new Set();
      hidden.add(row.key);
      continue;
    }
    collapsedDepth = Infinity;
    if (row.expandable) {
      const open = row.expanded !== undefined ? row.expanded : expandedSet.has(row.key);
      if (!open) collapsedDepth = row.level;
    }
  }
  return hidden;
}

function measureViewportHeight(el: HTMLElement): number {
  const client = el.clientHeight;
  if (client > 0) return client;
  const rect = el.getBoundingClientRect().height;
  return rect > 0 ? Math.round(rect) : 0;
}

function optionFields(options: VirtualTreeOptions) {
  return {
    rows: options.rows ?? [],
    rowHeight: normalizePositiveInt(options.rowHeight, DEFAULT_ROW_HEIGHT),
    overscan: normalizeNonNegativeInt(options.overscan, DEFAULT_OVERSCAN),
    ssrCount: normalizePositiveInt(options.ssrCount, DEFAULT_SSR_COUNT),
    expandOnActivate: options.expandOnActivate ?? true,
    loop: options.loop ?? false,
    disabled: options.disabled ?? false,
  };
}

export const virtualTreeLive = ["dropTarget"] as const;

export const virtualTreeOptionSchema = {
  rows: "value",
  rowHeight: "number",
  overscan: "number",
  ssrCount: "number",
  selected: "string",
  defaultSelected: "string",
  onSelectedChange: "callback",
  expanded: "list",
  defaultExpanded: "list",
  onExpandedChange: "callback",
  expandOnActivate: "boolean",
  loop: "boolean",
  disabled: "boolean",
  onToggle: "callback",
  onSelect: "callback",
  onActivate: "callback",
  onFocusChange: "callback",
  controller: "value",
} as const;

export function virtualTreeState(options: VirtualTreeOptions): VirtualTreeState {
  return {
    ...optionFields(options),
    selected: options.selected !== undefined ? options.selected : (options.defaultSelected ?? null),
    expanded: [...(options.expanded ?? options.defaultExpanded ?? [])],
    focused: null,
    dropTarget: null,
    virtualVersion: 0,
  };
}

export function virtualTreeSync(options: VirtualTreeOptions): Partial<VirtualTreeState> {
  const patch: Partial<VirtualTreeState> = optionFields(options);
  if (options.selected !== undefined) patch.selected = options.selected;
  if (options.expanded !== undefined) patch.expanded = [...options.expanded];
  return patch;
}

export function createVirtualTree<
  Options extends VirtualTreeOptions,
  State extends VirtualTreeState,
  Slot extends string = string,
>(context: PrimitiveContext<Options, State, Slot>, config?: CreateVirtualTreeConfig) {
  const itemSlot = config?.itemSlot ?? "item";
  const change = createChange(
    context as unknown as PrimitiveContext<VirtualTreeOptions, VirtualTreeState, Slot>,
  );
  const typeahead = createTypeahead();

  let viewportEl: HTMLElement | null = null;
  let lastViewportHeight = 0;
  let domFocusedKey: string | null = null;
  let pendingReveal: { key: string; align: VirtualAlign; focus: boolean } | null = null;
  let pendingScroll: { index: number; align: VirtualAlign } | null = null;
  let suppressVirtualBump = false;
  let connected = false;

  let cachedRowsRef: readonly VirtualTreeRow[] | null = null;
  let cachedIndexMap = new Map<string, number>();
  let cachedTypeaheadLabels: string[] | null = null;
  let cachedHiddenRowsRef: readonly VirtualTreeRow[] | null = null;
  let cachedHiddenExpandedRef: readonly string[] | null = null;
  let cachedHiddenKeys: ReadonlySet<string> | null = null;
  let cachedSsrKey = "";
  let cachedSsrItems: VirtualItem[] = [];

  const setPatch = (patch: Partial<VirtualTreeState>) => context.store.set(patch as Partial<State>);

  function getIndexMap(rows: readonly VirtualTreeRow[]): ReadonlyMap<string, number> {
    if (rows !== cachedRowsRef) {
      cachedRowsRef = rows;
      cachedTypeaheadLabels = null;
      const next = new Map<string, number>();
      for (let i = 0; i < rows.length; i++) next.set(rows[i]!.key, i);
      cachedIndexMap = next;
    }
    return cachedIndexMap;
  }

  function getHiddenKeys(state: VirtualTreeState): ReadonlySet<string> | null {
    if (state.rows !== cachedHiddenRowsRef || state.expanded !== cachedHiddenExpandedRef) {
      cachedHiddenRowsRef = state.rows;
      cachedHiddenExpandedRef = state.expanded;
      cachedHiddenKeys = computeHiddenKeys(state.rows, state.expanded);
    }
    return cachedHiddenKeys;
  }

  function indexOf(state: VirtualTreeState, key: string): number {
    return getIndexMap(state.rows).get(key) ?? -1;
  }

  function isRowHidden(state: VirtualTreeState, key: string): boolean {
    const hidden = getHiddenKeys(state);
    return hidden !== null && hidden.has(key);
  }

  function isRowNavigable(state: VirtualTreeState, index: number): boolean {
    const row = state.rows[index];
    if (!row) return false;
    return !isRowSkipped(row) && !isRowHidden(state, row.key);
  }

  function firstNavigableIndex(state: VirtualTreeState): number {
    for (let i = 0; i < state.rows.length; i++) {
      if (isRowNavigable(state, i)) return i;
    }
    return -1;
  }

  function lastNavigableIndex(state: VirtualTreeState): number {
    for (let i = state.rows.length - 1; i >= 0; i--) {
      if (isRowNavigable(state, i)) return i;
    }
    return -1;
  }

  function nextNavigableIndex(state: VirtualTreeState, from: number, step: 1 | -1): number {
    const len = state.rows.length;
    if (len === 0) return -1;
    for (let i = from + step; i >= 0 && i < len; i += step) {
      if (isRowNavigable(state, i)) return i;
    }
    if (state.loop) {
      const start = step > 0 ? 0 : len - 1;
      for (let i = start; i !== from; i += step) {
        if (isRowNavigable(state, i)) return i;
      }
    }
    return -1;
  }

  function pageTargetIndex(state: VirtualTreeState, from: number, direction: 1 | -1): number {
    const len = state.rows.length;
    if (len === 0) return -1;
    const height = lastViewportHeight > 0 ? lastViewportHeight : FALLBACK_VIEWPORT_HEIGHT;
    const pageRows = Math.max(1, Math.floor(height / state.rowHeight));
    const raw = Math.max(0, Math.min(len - 1, from + direction * pageRows));
    for (let i = raw; i >= 0 && i < len; i += direction) {
      if (isRowNavigable(state, i)) return i;
    }
    for (let i = raw - direction; i !== from && i >= 0 && i < len; i -= direction) {
      if (isRowNavigable(state, i)) return i;
    }
    return from;
  }

  function firstChildIndex(state: VirtualTreeState, parentIndex: number): number {
    const parent = state.rows[parentIndex];
    if (!parent) return -1;
    for (let i = parentIndex + 1; i < state.rows.length; i++) {
      const candidate = state.rows[i]!;
      if (candidate.level <= parent.level) break;
      if (isRowNavigable(state, i)) return i;
    }
    return -1;
  }

  function parentRowIndex(state: VirtualTreeState, childIndex: number): number {
    const child = state.rows[childIndex];
    if (!child || child.level <= 1) return -1;
    for (let i = childIndex - 1; i >= 0; i--) {
      const candidate = state.rows[i]!;
      if (candidate.level < child.level) {
        return isRowNavigable(state, i) ? i : -1;
      }
    }
    return -1;
  }

  function getTypeaheadLabels(state: VirtualTreeState): string[] {
    getIndexMap(state.rows);
    const hidden = getHiddenKeys(state);
    if (!cachedTypeaheadLabels || hidden !== null) {
      const labels = state.rows.map((row) =>
        isRowSkipped(row) || (hidden !== null && hidden.has(row.key)) ? "" : row.label,
      );
      if (hidden === null) cachedTypeaheadLabels = labels;
      return labels;
    }
    return cachedTypeaheadLabels;
  }

  function keptIndices(): number[] {
    const state = context.store.get();
    const map = getIndexMap(state.rows);
    const indices: number[] = [];
    const pushKey = (key: string | null) => {
      if (!key) return;
      const idx = map.get(key);
      if (idx !== undefined && !indices.includes(idx)) indices.push(idx);
    };
    pushKey(state.focused);
    pushKey(domFocusedKey);
    if (indices.length === 0 && state.rows.length > 0) {
      const selIdx = state.selected !== null ? (map.get(state.selected) ?? -1) : -1;
      if (selIdx >= 0 && isRowNavigable(state, selIdx)) {
        indices.push(selIdx);
      } else {
        const first = firstNavigableIndex(state);
        if (first >= 0) indices.push(first);
      }
    }
    return indices;
  }

  const virtualizer = createVirtualizer({
    count: () => context.store.get().rows.length,
    estimate: () => context.store.get().rowHeight,
    key: (index) => context.store.get().rows[index]?.key ?? String(index),
    overscan: context.store.get().overscan,
    keep: keptIndices,
  });

  const unsubscribeVirtualizer = virtualizer.subscribe(() => {
    if (suppressVirtualBump) return;
    const current = context.store.get();
    setPatch({ virtualVersion: current.virtualVersion + 1 });
  });

  function refreshVirtualizer(bump = true): void {
    const prev = suppressVirtualBump;
    if (!bump) suppressVirtualBump = true;
    try {
      virtualizer.refresh();
    } finally {
      suppressVirtualBump = prev;
    }
  }

  function scrollRowIntoView(index: number, align: VirtualAlign = "auto"): void {
    const state = context.store.get();
    if (index < 0 || index >= state.rows.length) return;
    if (!viewportEl || typeof viewportEl.scrollTo === "function") {
      virtualizer.scrollToIndex(index, { align });
    } else {
      // jsdom does not implement Element.prototype.scrollTo; fall back to direct scrollTop updates.
      const height = measureViewportHeight(viewportEl);
      if (height > 0) {
        const rowTop = index * state.rowHeight;
        const rowBottom = rowTop + state.rowHeight;
        const curTop = viewportEl.scrollTop;
        let nextTop = curTop;
        if (align === "start") nextTop = rowTop;
        else if (align === "end") nextTop = Math.max(0, rowBottom - height);
        else if (align === "center") nextTop = Math.max(0, rowTop - (height - state.rowHeight) / 2);
        else if (rowTop < curTop) nextTop = rowTop;
        else if (rowBottom > curTop + height) nextTop = rowBottom - height;
        if (nextTop !== curTop) viewportEl.scrollTop = nextTop;
      }
    }
    refreshVirtualizer();
  }

  function notifyFocus(key: string | null, reason: VirtualTreeReason, event?: Event): void {
    context.options().onFocusChange?.(key, { reason, event: eventForReason(reason, event) });
  }

  const roving = createRovingFocus<State, VirtualTreeItemProps>(context, {
    slot: itemSlot,
    key: "focused" as keyof State & string,
    remember: true,
    disabled: (item) => {
      const state = context.store.get();
      if (state.disabled) return true;
      const idx = indexOf(state, item.key);
      return idx < 0 || !isRowNavigable(state, idx);
    },
    focusable: (item) => {
      const state = context.store.get();
      const idx = indexOf(state, item.key);
      return idx >= 0 && !isRowHidden(state, item.key) && !isRowSkipped(state.rows[idx]!);
    },
    preferred: (item) => {
      const state = context.store.get();
      return state.selected !== null && item.key === state.selected;
    },
    claims: (state, item) => {
      const idx = indexOf(state, item.key);
      if (idx < 0 || !isRowNavigable(state, idx)) return false;
      if (state.selected !== null) {
        const selIdx = indexOf(state, state.selected);
        if (selIdx >= 0 && isRowNavigable(state, selIdx)) return item.key === state.selected;
      }
      return true;
    },
    move: (event, { from, rtl }) => {
      const state = context.store.get();
      if (state.disabled || event.ctrlKey || event.metaKey || event.altKey) return undefined;
      const currentIdx = indexOf(state, from.key);
      if (currentIdx < 0) return undefined;

      const expandKey = rtl ? "ArrowLeft" : "ArrowRight";
      const collapseKey = rtl ? "ArrowRight" : "ArrowLeft";

      let targetIdx = -1;
      let align: VirtualAlign = "auto";

      if (event.key === "ArrowDown") {
        targetIdx = nextNavigableIndex(state, currentIdx, 1);
        if (targetIdx < 0) return from.key;
      } else if (event.key === "ArrowUp") {
        targetIdx = nextNavigableIndex(state, currentIdx, -1);
        if (targetIdx < 0) return from.key;
      } else if (event.key === "Home") {
        targetIdx = firstNavigableIndex(state);
        align = "start";
        if (targetIdx < 0) return from.key;
      } else if (event.key === "End") {
        targetIdx = lastNavigableIndex(state);
        align = "end";
        if (targetIdx < 0) return from.key;
      } else if (event.key === "PageDown") {
        targetIdx = pageTargetIndex(state, currentIdx, 1);
        if (targetIdx < 0) return from.key;
      } else if (event.key === "PageUp") {
        targetIdx = pageTargetIndex(state, currentIdx, -1);
        if (targetIdx < 0) return from.key;
      } else if (event.key === expandKey) {
        const row = state.rows[currentIdx]!;
        if (row.expandable && isRowExpanded(state, row)) {
          targetIdx = firstChildIndex(state, currentIdx);
          if (targetIdx < 0) return from.key;
        } else {
          return undefined;
        }
      } else if (event.key === collapseKey) {
        const row = state.rows[currentIdx]!;
        if (row.expandable && isRowExpanded(state, row)) return undefined;
        targetIdx = parentRowIndex(state, currentIdx);
        if (targetIdx < 0) return from.key;
      } else if (
        isTypeaheadKey(event) ||
        (event.key === " " && typeahead.active() && !event.shiftKey)
      ) {
        const labels = getTypeaheadLabels(state);
        const match = typeahead(event.key, labels, currentIdx);
        if (match < 0) return event.key === " " ? from.key : undefined;
        targetIdx = match;
      } else {
        return undefined;
      }

      if (targetIdx < 0 || targetIdx >= state.rows.length) return from.key;
      pendingScroll = { index: targetIdx, align };
      return state.rows[targetIdx]!.key;
    },
  });

  function toggle(key: string, open: boolean, details?: VirtualTreeChangeDetails): boolean {
    const state = context.store.get();
    if (state.disabled) return false;
    const idx = indexOf(state, key);
    if (idx < 0) return false;
    const row = state.rows[idx]!;
    if (!row.expandable || isRowSkipped(row)) return false;
    const currentlyOpen = isRowExpanded(state, row);
    if (currentlyOpen === open) return false;

    const reason = details?.reason ?? "imperative";
    const event = eventForReason(reason, details?.event);

    if (row.expanded === undefined) {
      const nextExpanded = open
        ? [...state.expanded.filter((entry) => entry !== key), key]
        : state.expanded.filter((entry) => entry !== key);
      const committed = change("expanded", nextExpanded, { reason, event });
      if (!committed) return false;
    }

    context.options().onToggle?.(key, open, { reason, event });
    return true;
  }

  function expand(key: string, details?: VirtualTreeChangeDetails): boolean {
    return toggle(key, true, details);
  }

  function collapse(key: string, details?: VirtualTreeChangeDetails): boolean {
    return toggle(key, false, details);
  }

  function select(key: string | null, details?: VirtualTreeChangeDetails): boolean {
    const state = context.store.get();
    if (state.disabled) return false;
    if (key !== null) {
      const idx = indexOf(state, key);
      if (idx < 0) return false;
      const row = state.rows[idx]!;
      if (isRowSkipped(row) || row.placeholder) return false;
    }
    const reason = details?.reason ?? "imperative";
    const event = eventForReason(reason, details?.event);
    const committed = change("selected", key, { reason, event });
    if (!committed) return false;
    if (key !== null) {
      roving.remember(key);
      context.options().onSelect?.(key, { reason, event });
    }
    refreshVirtualizer();
    return true;
  }

  function activate(key: string, details?: VirtualTreeChangeDetails): boolean {
    const state = context.store.get();
    if (state.disabled) return false;
    const idx = indexOf(state, key);
    if (idx < 0) return false;
    const row = state.rows[idx]!;
    if (isRowSkipped(row)) return false;

    const reason = details?.reason ?? "item-press";
    const event = eventForReason(reason, details?.event);

    roving.remember(key);

    if (row.placeholder) {
      context.options().onActivate?.(key, { reason, event });
      return true;
    }

    if (row.expandable && state.expandOnActivate) {
      toggle(key, !isRowExpanded(state, row), { reason, event });
      context.options().onActivate?.(key, { reason, event });
      return true;
    }

    select(key, { reason, event });
    context.options().onActivate?.(key, { reason, event });
    return true;
  }

  function focus(key?: string): boolean {
    const state = context.store.get();
    if (state.disabled) return false;
    if (key === undefined) {
      roving.focus();
      refreshVirtualizer();
      return true;
    }
    const idx = indexOf(state, key);
    if (idx < 0 || !isRowNavigable(state, idx)) return false;
    roving.focus(key);
    scrollRowIntoView(idx, "auto");
    notifyFocus(key, "imperative");
    return true;
  }

  function flushPendingReveal(): boolean {
    if (!pendingReveal || !viewportEl) return false;
    const height = measureViewportHeight(viewportEl);
    if (height <= 0) return false;
    const state = context.store.get();
    const idx = indexOf(state, pendingReveal.key);
    if (idx < 0 || isRowHidden(state, pendingReveal.key)) return false;
    const req = pendingReveal;
    pendingReveal = null;
    if (req.focus) roving.focus(req.key);
    else roving.remember(req.key);
    scrollRowIntoView(idx, req.align);
    return true;
  }

  // A deferred reveal returns text instead of false so the agent bridge reports it as
  // waiting rather than failing with "changed nothing".
  function reveal(key: string, options?: VirtualTreeRevealOptions): boolean | string {
    const align = options?.align ?? "auto";
    const shouldFocus = options?.focus ?? false;
    const state = context.store.get();
    const idx = indexOf(state, key);
    const height = viewportEl ? measureViewportHeight(viewportEl) : 0;
    if (idx < 0) {
      pendingReveal = { key, align, focus: shouldFocus };
      return false;
    }
    if (height <= 0 || isRowHidden(state, key)) {
      pendingReveal = { key, align, focus: shouldFocus };
      return `${key} scrolls into view once the tree shows it.`;
    }
    pendingReveal = null;
    if (shouldFocus) roving.focus(key);
    else roving.remember(key);
    scrollRowIntoView(idx, align);
    return true;
  }

  function setDropTarget(target: VirtualTreeDropTarget): void {
    const current = context.store.get().dropTarget;
    if (current !== target) setPatch({ dropTarget: target });
  }

  function handleItemKeyDown(event: KeyboardEvent, el: HTMLElement, key: string): void {
    const state = context.store.get();
    if (event.defaultPrevented || state.disabled || isTextTarget(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const idx = indexOf(state, key);
    if (idx < 0) return;
    const row = state.rows[idx]!;

    if (event.key === "Enter" || (event.key === " " && !typeahead.active())) {
      event.preventDefault();
      activate(key, { reason: "item-press", event });
      return;
    }

    const rtl = isRTL(el);
    const expandKey = rtl ? "ArrowLeft" : "ArrowRight";
    const collapseKey = rtl ? "ArrowRight" : "ArrowLeft";

    if (event.key === expandKey && row.expandable && !isRowExpanded(state, row)) {
      event.preventDefault();
      toggle(key, true, { reason: "list-navigation", event });
      return;
    }

    if (event.key === collapseKey && row.expandable && isRowExpanded(state, row)) {
      event.preventDefault();
      toggle(key, false, { reason: "list-navigation", event });
      return;
    }

    pendingScroll = null;
    const moved = roving.keydown(event, el);
    const scrollReq = pendingScroll as { index: number; align: VirtualAlign } | null;
    pendingScroll = null;

    if (moved) {
      if (scrollReq) {
        scrollRowIntoView(scrollReq.index, scrollReq.align);
      } else {
        refreshVirtualizer();
      }
      if (moved.key !== moved.from) {
        const reason: VirtualTreeReason =
          isTypeaheadKey(event) || event.key === " " ? "typeahead" : "list-navigation";
        notifyFocus(moved.key, reason, event);
      }
    }
  }

  function handleItemFocusIn(key: string): void {
    if (domFocusedKey !== key) {
      domFocusedKey = key;
      refreshVirtualizer();
    }
  }

  function handleRootFocusOut(event: FocusEvent, el: HTMLElement): void {
    const related = event.relatedTarget;
    if (related instanceof Node && el.contains(related)) return;
    if (domFocusedKey !== null) {
      domFocusedKey = null;
      refreshVirtualizer();
    }
  }

  function bindViewport(el: HTMLElement): () => void {
    viewportEl = el;
    connected = true;
    const disconnect = virtualizer.connect(el);
    lastViewportHeight = measureViewportHeight(el);

    const onResize = () => {
      const nextHeight = measureViewportHeight(el);
      const changed = nextHeight !== lastViewportHeight;
      lastViewportHeight = nextHeight;
      if (nextHeight > 0) {
        if (!flushPendingReveal() && changed) refreshVirtualizer();
      }
    };

    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    observer?.observe(el);

    if (lastViewportHeight > 0) flushPendingReveal();
    refreshVirtualizer();

    return () => {
      observer?.disconnect();
      disconnect();
      if (viewportEl === el) {
        viewportEl = null;
        connected = false;
        lastViewportHeight = 0;
      }
    };
  }

  function visibleItems(state: VirtualTreeState): readonly VirtualItem[] {
    if (connected) {
      const current = virtualizer.items();
      if (current.length > 0 || state.rows.length === 0) return current;
    }
    const count = Math.min(state.rows.length, state.ssrCount);
    const cacheKey = `${state.rows.length}:${count}:${state.rowHeight}:${state.focused ?? ""}:${state.selected ?? ""}`;
    if (cachedSsrKey === cacheKey && cachedSsrItems.length >= count) {
      let same = true;
      for (let i = 0; i < count; i++) {
        if (cachedSsrItems[i]?.key !== state.rows[i]?.key) {
          same = false;
          break;
        }
      }
      if (same) return cachedSsrItems;
    }
    const items: VirtualItem[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < count; i++) {
      const row = state.rows[i]!;
      seen.add(i);
      items.push({ index: i, key: row.key, start: i * state.rowHeight, size: state.rowHeight });
    }
    const map = getIndexMap(state.rows);
    for (const extraKey of [state.focused, state.selected]) {
      if (!extraKey) continue;
      const idx = map.get(extraKey);
      if (idx !== undefined && !seen.has(idx)) {
        seen.add(idx);
        items.push({
          index: idx,
          key: extraKey,
          start: idx * state.rowHeight,
          size: state.rowHeight,
        });
      }
    }
    items.sort((a, b) => a.index - b.index);
    cachedSsrKey = cacheKey;
    cachedSsrItems = items;
    return items;
  }

  context.onOptions((nextOptions, synced) => {
    const nextRows = nextOptions.rows ?? context.store.get().rows;
    const prevRows = context.store.get().rows;
    if (nextRows !== prevRows) {
      getIndexMap(nextRows);
      if (domFocusedKey && !cachedIndexMap.has(domFocusedKey)) domFocusedKey = null;
      // Avoid bumping virtualVersion while sync is already applying the new rows patch.
      refreshVirtualizer(false);
      if (synced && pendingReveal && viewportEl && measureViewportHeight(viewportEl) > 0) {
        const idx = cachedIndexMap.get(pendingReveal.key);
        if (idx !== undefined) {
          const req = pendingReveal;
          pendingReveal = null;
          const rowTop = idx * (synced.rowHeight ?? context.store.get().rowHeight);
          const height = measureViewportHeight(viewportEl);
          const rowHeight = synced.rowHeight ?? context.store.get().rowHeight;
          const curTop = viewportEl.scrollTop;
          if (req.align === "start") viewportEl.scrollTop = rowTop;
          else if (req.align === "end")
            viewportEl.scrollTop = Math.max(0, rowTop + rowHeight - height);
          else if (req.align === "center")
            viewportEl.scrollTop = Math.max(0, rowTop - (height - rowHeight) / 2);
          else if (rowTop < curTop) viewportEl.scrollTop = rowTop;
          else if (rowTop + rowHeight > curTop + height)
            viewportEl.scrollTop = rowTop + rowHeight - height;
          synced.focused = req.key;
          refreshVirtualizer(false);
        }
      }
    }
  });

  context.onDestroy(() => {
    unsubscribeVirtualizer();
    typeahead.reset();
    viewportEl = null;
    connected = false;
    pendingReveal = null;
    domFocusedKey = null;
  });

  return {
    roving,
    virtualizer,
    focus,
    select,
    expand,
    collapse,
    toggle,
    activate,
    reveal,
    setDropTarget,
    indexOf,
    isRowHidden,
    visibleItems,
    viewportHeight: () => lastViewportHeight,
    handleItemKeyDown,
    handleItemFocusIn,
    handleRootFocusOut,
    bindViewport,
  };
}

export type VirtualTreeApi = ReturnType<typeof createVirtualTree>;
export type VirtualTreeController = VirtualTreeApi;
export const createVirtualTreeController = (): VirtualTreeController =>
  createController<VirtualTreeApi>();

export function virtualTreeSlots(slot: SlotFactory<VirtualTreeState, VirtualTreeApi>) {
  return {
    root: slot({
      role: "tree",
      keys: { none: "Tree items handle navigation keys with roving focus." },
      selects: selects({
        focused: [],
        selected: [],
        expanded: [],
        virtualVersion: [],
      }),
      attrs: (state) => ({
        "aria-disabled": state.disabled ? "true" : undefined,
        "data-disabled": state.disabled ? "" : undefined,
      }),
      live: live((state) => ({
        "data-drop-root": state.dropTarget === VIRTUAL_TREE_ROOT ? "" : undefined,
      })),
      on: {
        focusout: (event, { el, api }) => {
          if (el) api.handleRootFocusOut(event, el);
        },
      },
    }),
    viewport: slot<{}, VirtualTreeViewportState>({
      selects: selects({
        focused: [],
        selected: [],
        expanded: [],
      }),
      state: (state, { api }) => ({
        items: api.visibleItems(state),
        totalSize: state.rows.length * state.rowHeight,
        viewportHeight: api.viewportHeight(),
      }),
      bind: (el, { api }) => api.bindViewport(el),
    }),
    spacer: slot({
      selects: selects({
        focused: [],
        selected: [],
        expanded: [],
        virtualVersion: [],
      }),
      attrs: (state) => ({
        style: css({
          position: "relative",
          height: `${state.rows.length * state.rowHeight}px`,
        }),
      }),
    }),
    item: slot<VirtualTreeItemProps, VirtualTreeItemState>({
      role: "treeitem",
      focus: "roving",
      keys: TREE_HANDLED_KEYS,
      props: { value: "key", index: "number", start: "number" },
      selects: selects({
        focused: ({ key }) => [key, null],
        selected: ({ key }) => [key],
        expanded: ({ key }) => [key],
        virtualVersion: [],
      }),
      present: (state, { key, api }) => !api.isRowHidden(state, key),
      attrs: (state, part) => {
        const index = part.props.index ?? part.api.indexOf(state, part.key);
        const row = index >= 0 ? state.rows[index] : undefined;
        const expandable = Boolean(row?.expandable);
        const expanded = expandable && isRowExpanded(state, row!);
        const selected = state.selected === part.key;
        const focused = state.focused === part.key;
        const disabled = state.disabled || Boolean(row?.disabled);
        const skipped = state.disabled || (row ? isRowSkipped(row) : false);
        const placeholder = Boolean(row?.placeholder);
        return {
          id: `${part.id}-item-${idPart(part.key)}`,
          tabindex: part.api.roving.tabIndex(state, part),
          "aria-level": row ? String(row.level) : undefined,
          "aria-setsize": row?.setSize !== undefined ? String(row.setSize) : undefined,
          "aria-posinset": row?.posInSet !== undefined ? String(row.posInSet) : undefined,
          "aria-selected": String(selected),
          "aria-expanded": expandable ? String(expanded) : undefined,
          "aria-disabled": disabled || skipped ? "true" : undefined,
          "data-row-index": index >= 0 ? String(index) : undefined,
          "data-level": row ? String(row.level) : undefined,
          "data-focused": focused ? "" : undefined,
          "data-selected": selected ? "" : undefined,
          "data-expanded": expanded ? "" : undefined,
          "data-expandable": expandable ? "" : undefined,
          "data-disabled": disabled ? "" : undefined,
          "data-placeholder": placeholder ? "" : undefined,
          style:
            part.props.start !== undefined
              ? css({ transform: `translateY(${part.props.start}px)` })
              : undefined,
        };
      },
      state: (state, part): VirtualTreeItemState => {
        const index = part.props.index ?? part.api.indexOf(state, part.key);
        const row = index >= 0 ? state.rows[index] : undefined;
        const expandable = Boolean(row?.expandable);
        return {
          row,
          index,
          level: row?.level ?? 1,
          expandable,
          expanded: expandable && isRowExpanded(state, row!),
          selected: state.selected === part.key,
          focused: state.focused === part.key,
          disabled: state.disabled || Boolean(row?.disabled),
          placeholder: Boolean(row?.placeholder),
        };
      },
      live: live((state, { key }) => ({
        "data-drop-target":
          state.dropTarget !== VIRTUAL_TREE_ROOT && state.dropTarget === key ? "" : undefined,
      })),
      press: ({ api, key }, event) => {
        api.activate(key, { reason: "item-press", event });
      },
      on: {
        keydown: (event, { el, api, key }) => {
          if (el) api.handleItemKeyDown(event, el, key);
        },
        focusin: (_event, { api, key }) => {
          api.handleItemFocusIn(key);
        },
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
  };
}

export const virtualTree = definePrimitive({
  name: "virtual-tree",
  options: virtualTreeOptionSchema,
  controlled: ["selected", "expanded"],
  live: [...virtualTreeLive],
  state: (options: VirtualTreeOptions): VirtualTreeState => virtualTreeState(options),
  sync: (options) => virtualTreeSync(options),
  api: (context) => createVirtualTree(context),
  slots: (slot) => virtualTreeSlots(slot),
  agent: {
    actions: ["focus", "select", "expand", "collapse", "reveal"],
  },
});
