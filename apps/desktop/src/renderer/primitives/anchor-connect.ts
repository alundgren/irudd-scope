import {
  announce,
  bindDrag,
  definePrimitive,
  dragThreshold,
  live,
  type PrimitiveContext,
} from "@ui-sdk/core";

export type AnchorPoint = { x: number; y: number };

export type AnchorEndpoint = {
  boxId: string;
  rx: number;
  ry: number;
  x?: number;
  y?: number;
};

export type AnchorConnectMode = "drag" | "click" | "keyboard" | "reattach";

export type AnchorConnectReason = "drag" | "click" | "connect-key" | "reattach" | "imperative";

export type AnchorConnectDraft = {
  mode: AnchorConnectMode;
  from: AnchorEndpoint;
  to: AnchorEndpoint | null;
  point: AnchorPoint;
  createBox: boolean;
  connectorId?: string;
  end?: "from" | "to";
};

export type AnchorConnectMessage =
  | { type: "start"; from: string }
  | { type: "target"; from: string; to: string }
  | { type: "connect"; from: string; to: string }
  | { type: "reattach"; connectorId: string; end: "from" | "to"; to: string }
  | { type: "create-box"; from: string }
  | { type: "cancel"; from: string };

export type AnchorConnectBehaviorOptions<State extends object> = {
  draft: keyof State & string;
  candidates: () => readonly string[];
  connect: (
    from: AnchorEndpoint,
    to: AnchorEndpoint,
    details: { reason: AnchorConnectReason; event?: Event },
  ) => boolean;
  canConnect?: (from: AnchorEndpoint, to: AnchorEndpoint) => boolean;
  point?: (clientX: number, clientY: number) => AnchorPoint;
  anchorPoint?: (endpoint: AnchorEndpoint) => AnchorPoint | undefined;
  resolveTarget?: (
    point: AnchorPoint,
    from: AnchorEndpoint,
    context: { mode: AnchorConnectMode; connectorId?: string; end?: "from" | "to" },
  ) => AnchorEndpoint | null;
  defaultAnchor?: (boxId: string, from: AnchorEndpoint) => AnchorEndpoint;
  createDistance?: () => number;
  canCreateBox?: () => boolean;
  threshold?: () => number;
  disabled?: () => boolean;
  onCreateConnectedBox?: (
    from: AnchorEndpoint,
    point: AnchorPoint,
    details: { reason: AnchorConnectReason; event?: Event },
  ) => boolean | void;
  onReattach?: (
    connectorId: string,
    end: "from" | "to",
    target: AnchorEndpoint,
    details: { reason: "reattach"; event?: Event },
  ) => boolean | void;
  onDraftChange?: (draft: AnchorConnectDraft | null, details: { event?: Event }) => void;
  label?: (boxId: string) => string;
  message?: (message: AnchorConnectMessage, label: (boxId: string) => string) => string;
  doc?: () => Document | undefined;
};

export type AnchorConnectOptions = {
  candidates?: readonly string[];
  canConnect?: (from: AnchorEndpoint, to: AnchorEndpoint) => boolean;
  point?: (clientX: number, clientY: number) => AnchorPoint;
  anchorPoint?: (endpoint: AnchorEndpoint) => AnchorPoint;
  resolveTarget?: (
    point: AnchorPoint,
    from: AnchorEndpoint,
    context: { mode: AnchorConnectMode; connectorId?: string; end?: "from" | "to" },
  ) => AnchorEndpoint | null;
  resolveStripAnchor?: (
    boxId: string,
    point: AnchorPoint,
    props: { id?: string; box: string; rx?: number; ry?: number },
  ) => AnchorEndpoint;
  defaultAnchor?: (boxId: string, from: AnchorEndpoint) => AnchorEndpoint;
  createDistance?: number | (() => number);
  threshold?: number;
  disabled?: boolean;
  onConnect?: (
    from: AnchorEndpoint,
    to: AnchorEndpoint,
    details: { reason: AnchorConnectReason; event?: Event },
  ) => boolean | void;
  onCreateConnectedBox?: (
    from: AnchorEndpoint,
    point: AnchorPoint,
    details: { reason: AnchorConnectReason; event?: Event },
  ) => boolean | void;
  onReattach?: (
    connectorId: string,
    end: "from" | "to",
    target: AnchorEndpoint,
    details: { reason: "reattach"; event?: Event },
  ) => boolean | void;
  onDraftChange?: (draft: AnchorConnectDraft | null, details: { event?: Event }) => void;
  label?: (boxId: string) => string;
  message?: (message: AnchorConnectMessage, label: (boxId: string) => string) => string;
};

export type AnchorConnectState = {
  draft: AnchorConnectDraft | null;
  disabled: boolean;
};

const DEFAULT_CREATE_DISTANCE = 30;

export function anchorConnectMessage(
  message: AnchorConnectMessage,
  label: (boxId: string) => string,
): string {
  switch (message.type) {
    case "start":
      return `Connecting from ${label(message.from)}. Arrows choose a box, Enter connects, Escape cancels.`;
    case "target":
      return `To ${label(message.to)}.`;
    case "connect":
      return `Connected ${label(message.from)} to ${label(message.to)}.`;
    case "reattach":
      return `Reattached connector to ${label(message.to)}.`;
    case "create-box":
      return `Created box connected from ${label(message.from)}.`;
    case "cancel":
      return "Connection canceled.";
  }
}

export function createAnchorConnect<State extends object>(
  context: Pick<PrimitiveContext<unknown, State, string>, "store" | "onDestroy">,
  options: AnchorConnectBehaviorOptions<State>,
) {
  let stopDrag: (() => void) | null = null;
  let stopClick: (() => void) | null = null;

  const getDraft = (state = context.store.get()): AnchorConnectDraft | null =>
    (state[options.draft] as AnchorConnectDraft | null) ?? null;

  const labelOf = (boxId: string) => options.label?.(boxId) ?? boxId;

  const say = (msg: AnchorConnectMessage) => {
    const text = (options.message ?? anchorConnectMessage)(msg, labelOf);
    if (!text) return;
    const doc = options.doc?.() ?? (typeof document !== "undefined" ? document : undefined);
    announce(text, { doc });
  };

  const toWorld = (clientX: number, clientY: number): AnchorPoint =>
    options.point ? options.point(clientX, clientY) : { x: clientX, y: clientY };

  const resolveEndpointPoint = (endpoint: AnchorEndpoint): AnchorPoint => {
    if (endpoint.x !== undefined && endpoint.y !== undefined) {
      return { x: endpoint.x, y: endpoint.y };
    }
    return options.anchorPoint?.(endpoint) ?? { x: 0, y: 0 };
  };

  const withPoint = (endpoint: AnchorEndpoint, fallback?: AnchorPoint): AnchorEndpoint => {
    if (endpoint.x !== undefined && endpoint.y !== undefined) return endpoint;
    const pt = options.anchorPoint?.(endpoint) ?? fallback ?? { x: 0, y: 0 };
    return { ...endpoint, x: pt.x, y: pt.y };
  };

  const defaultAnchorFor = (boxId: string, from: AnchorEndpoint): AnchorEndpoint =>
    withPoint(
      options.defaultAnchor ? options.defaultAnchor(boxId, from) : { boxId, rx: 0.5, ry: 0.5 },
    );

  const isAllowed = (from: AnchorEndpoint, to: AnchorEndpoint): boolean => {
    if (from.boxId === to.boxId) return false;
    return options.canConnect ? options.canConnect(from, to) : true;
  };

  const isAllowedForReattach = (
    fixed: AnchorEndpoint,
    candidate: AnchorEndpoint,
    end: "from" | "to",
  ): boolean => {
    if (fixed.boxId === candidate.boxId) return false;
    if (!options.canConnect) return true;
    return end === "from"
      ? options.canConnect(candidate, fixed)
      : options.canConnect(fixed, candidate);
  };

  const validCandidates = (from: AnchorEndpoint): string[] =>
    options.candidates().filter((boxId) => isAllowed(from, defaultAnchorFor(boxId, from)));

  function cleanupDrag() {
    if (!stopDrag) return;
    const fn = stopDrag;
    stopDrag = null;
    fn();
  }

  function cleanupClick() {
    if (!stopClick) return;
    const fn = stopClick;
    stopClick = null;
    fn();
  }

  function setDraft(next: AnchorConnectDraft | null, event?: Event) {
    context.store.set({ [options.draft]: next } as Partial<State>);
    options.onDraftChange?.(next, { event });
  }

  context.onDestroy(() => {
    cleanupDrag();
    cleanupClick();
  });

  function enterClickMode(from: AnchorEndpoint, doc: Document | undefined, event?: Event) {
    cleanupClick();
    const startPt = resolveEndpointPoint(from);
    setDraft(
      {
        mode: "click",
        from,
        to: null,
        point: startPt,
        createBox: false,
      },
      event,
    );
    say({ type: "start", from: from.boxId });

    if (!doc) return;
    const onPointerMove = (moveEvent: PointerEvent) => {
      const current = getDraft();
      if (!current || current.mode !== "click") return;
      const world = toWorld(moveEvent.clientX, moveEvent.clientY);
      const resolved = options.resolveTarget?.(world, current.from, { mode: "click" }) ?? null;
      const valid =
        resolved && isAllowed(current.from, resolved) ? withPoint(resolved, world) : null;
      setDraft(
        {
          ...current,
          to: valid,
          point: valid ? resolveEndpointPoint(valid) : world,
        },
        moveEvent,
      );
    };
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape") return;
      const current = getDraft();
      if (!current || current.mode !== "click") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      cancel();
    };
    doc.addEventListener("pointermove", onPointerMove);
    doc.addEventListener("keydown", onKeyDown, true);
    stopClick = () => {
      doc.removeEventListener("pointermove", onPointerMove);
      doc.removeEventListener("keydown", onKeyDown, true);
    };
  }

  function active(): boolean {
    return getDraft() !== null;
  }

  function start(from: AnchorEndpoint | string): boolean {
    if (options.disabled?.()) return false;
    cleanupDrag();
    cleanupClick();
    const endpoint = withPoint(typeof from === "string" ? { boxId: from, rx: 1, ry: 0.5 } : from);
    if (validCandidates(endpoint).length === 0) return false;
    setDraft({
      mode: "keyboard",
      from: endpoint,
      to: null,
      point: resolveEndpointPoint(endpoint),
      createBox: false,
    });
    say({ type: "start", from: endpoint.boxId });
    return true;
  }

  function target(to: AnchorEndpoint | string | null): boolean {
    const current = getDraft();
    if (!current) return false;
    if (to === null) {
      setDraft({
        ...current,
        to: null,
        point: resolveEndpointPoint(current.from),
        createBox: false,
      });
      return true;
    }
    const endpoint = typeof to === "string" ? defaultAnchorFor(to, current.from) : withPoint(to);
    const allowed =
      current.mode === "reattach" && current.end
        ? isAllowedForReattach(current.from, endpoint, current.end)
        : isAllowed(current.from, endpoint);
    if (!allowed) return false;
    setDraft({
      ...current,
      to: endpoint,
      point: resolveEndpointPoint(endpoint),
      createBox: false,
    });
    say({ type: "target", from: current.from.boxId, to: endpoint.boxId });
    return true;
  }

  function commitReattach(
    connectorId: string,
    end: "from" | "to",
    to: AnchorEndpoint,
    event?: Event,
  ): boolean {
    const ok = options.onReattach?.(connectorId, end, to, { reason: "reattach", event }) !== false;
    if (ok) say({ type: "reattach", connectorId, end, to: to.boxId });
    return ok;
  }

  function commit(details?: { reason?: AnchorConnectReason; event?: Event }): boolean {
    const current = getDraft();
    if (!current || !current.to) return false;
    const { from, to, mode, connectorId, end } = current;
    cleanupDrag();
    cleanupClick();
    setDraft(null, details?.event);

    if (mode === "reattach" && connectorId && end) {
      return commitReattach(connectorId, end, to, details?.event);
    }
    const reason: AnchorConnectReason =
      details?.reason ?? (mode === "click" ? "click" : "connect-key");
    const ok = options.connect(from, to, { reason, event: details?.event });
    if (ok) say({ type: "connect", from: from.boxId, to: to.boxId });
    return ok;
  }

  function cancel(): void {
    const current = getDraft();
    cleanupDrag();
    cleanupClick();
    if (!current) return;
    setDraft(null);
    if (current.mode === "keyboard" || current.mode === "click") {
      say({ type: "cancel", from: current.from.boxId });
    }
  }

  function cycleKeyboardTarget(current: AnchorConnectDraft, forward: boolean): boolean {
    const list = validCandidates(current.from);
    if (!list.length) return true;
    const index = current.to ? list.indexOf(current.to.boxId) : -1;
    const nextIndex =
      index < 0
        ? forward
          ? 0
          : list.length - 1
        : (index + (forward ? 1 : -1) + list.length) % list.length;
    target(list[nextIndex]);
    return true;
  }

  function keydown(event: KeyboardEvent): boolean {
    const current = getDraft();
    if (!current) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return true;
    }
    if (current.mode !== "keyboard") return false;
    if (event.key === "Tab") {
      cancel();
      return false;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      commit({ reason: "connect-key", event });
      return true;
    }
    const dir =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (!dir) return false;
    event.preventDefault();
    event.stopPropagation();
    return cycleKeyboardTarget(current, dir > 0);
  }

  function updateDragDraft(
    startWorld: AnchorEndpoint,
    startPt: AnchorPoint,
    clientX: number,
    clientY: number,
    event: PointerEvent,
  ) {
    const world = toWorld(clientX, clientY);
    const resolved = options.resolveTarget?.(world, startWorld, { mode: "drag" }) ?? null;
    const valid = resolved && isAllowed(startWorld, resolved) ? withPoint(resolved, world) : null;
    const allowsCreate = options.canCreateBox
      ? options.canCreateBox()
      : Boolean(options.onCreateConnectedBox);
    const createBox =
      !valid &&
      allowsCreate &&
      Math.hypot(world.x - startPt.x, world.y - startPt.y) >
        (options.createDistance?.() ?? DEFAULT_CREATE_DISTANCE);
    setDraft(
      {
        mode: "drag",
        from: startWorld,
        to: valid,
        point: valid ? resolveEndpointPoint(valid) : world,
        createBox,
      },
      event,
    );
  }

  function pointerdown(event: PointerEvent, from: AnchorEndpoint, el: HTMLElement): void {
    if (options.disabled?.() || event.defaultPrevented || event.button !== 0 || !event.isPrimary) {
      return;
    }
    event.stopPropagation();
    cleanupDrag();
    cleanupClick();

    const startWorld = withPoint(from, toWorld(event.clientX, event.clientY));
    const startPt = resolveEndpointPoint(startWorld);
    const downX = event.clientX;
    const downY = event.clientY;
    const thresholdPx = options.threshold?.() ?? dragThreshold;
    let dragged = false;

    // Use threshold: 0 on bindDrag so a release before dragThreshold still fires onEnd as a tap.
    stopDrag = bindDrag(el, event, {
      threshold: 0,
      cancelOnEscape: true,
      onMove(sample) {
        if (!dragged) {
          if (Math.hypot(sample.x - downX, sample.y - downY) < thresholdPx) return;
          dragged = true;
        }
        updateDragDraft(startWorld, startPt, sample.x, sample.y, sample.event);
      },
      onEnd(upEvent, canceled) {
        stopDrag = null;
        if (canceled) {
          setDraft(null, upEvent);
          return;
        }
        if (!dragged) {
          enterClickMode(startWorld, el.ownerDocument, upEvent);
          return;
        }
        const finalDraft = getDraft();
        setDraft(null, upEvent);
        if (!finalDraft) return;
        if (finalDraft.to && isAllowed(startWorld, finalDraft.to)) {
          const ok = options.connect(startWorld, finalDraft.to, {
            reason: "drag",
            event: upEvent,
          });
          if (ok) say({ type: "connect", from: startWorld.boxId, to: finalDraft.to.boxId });
          return;
        }
        if (finalDraft.createBox && options.onCreateConnectedBox) {
          const ok = options.onCreateConnectedBox(startWorld, finalDraft.point, {
            reason: "drag",
            event: upEvent,
          });
          if (ok !== false) say({ type: "create-box", from: startWorld.boxId });
        }
      },
    });
  }

  function startReattach(
    event: PointerEvent,
    connectorId: string,
    end: "from" | "to",
    fixedEndpoint: AnchorEndpoint,
    el: HTMLElement,
  ): void {
    if (options.disabled?.() || event.defaultPrevented || event.button !== 0 || !event.isPrimary) {
      return;
    }
    event.stopPropagation();
    cleanupDrag();
    cleanupClick();

    const fixed = withPoint(fixedEndpoint);
    const initialWorld = toWorld(event.clientX, event.clientY);
    setDraft(
      {
        mode: "reattach",
        from: fixed,
        to: null,
        point: initialWorld,
        createBox: false,
        connectorId,
        end,
      },
      event,
    );

    stopDrag = bindDrag(el, event, {
      threshold: 0,
      cancelOnEscape: true,
      onMove(sample) {
        const world = toWorld(sample.x, sample.y);
        const resolved =
          options.resolveTarget?.(world, fixed, { mode: "reattach", connectorId, end }) ?? null;
        const valid =
          resolved && isAllowedForReattach(fixed, resolved, end)
            ? withPoint(resolved, world)
            : null;
        setDraft(
          {
            mode: "reattach",
            from: fixed,
            to: valid,
            point: valid ? resolveEndpointPoint(valid) : world,
            createBox: false,
            connectorId,
            end,
          },
          sample.event,
        );
      },
      onEnd(upEvent, canceled) {
        stopDrag = null;
        const finalDraft = getDraft();
        setDraft(null, upEvent);
        if (canceled || !finalDraft?.to) return;
        const ok = options.onReattach?.(connectorId, end, finalDraft.to, {
          reason: "reattach",
          event: upEvent,
        });
        if (ok !== false) {
          say({ type: "reattach", connectorId, end, to: finalDraft.to.boxId });
        }
      },
    });
  }

  function resolveClickTarget(
    boxId: string,
    from: AnchorEndpoint,
    event?: MouseEvent,
  ): AnchorEndpoint {
    if (event && options.resolveTarget) {
      const world = toWorld(event.clientX, event.clientY);
      const hit = options.resolveTarget(world, from, { mode: "click" });
      if (hit && hit.boxId === boxId) return withPoint(hit, world);
    }
    return defaultAnchorFor(boxId, from);
  }

  function clickNode(boxId: string, event?: MouseEvent): boolean {
    const current = getDraft();
    if (!current || current.mode !== "click" || boxId === current.from.boxId) return false;
    const targetEndpoint = resolveClickTarget(boxId, current.from, event);
    if (!isAllowed(current.from, targetEndpoint)) return false;
    cleanupClick();
    setDraft(null, event);
    const ok = options.connect(current.from, targetEndpoint, { reason: "click", event });
    if (ok) say({ type: "connect", from: current.from.boxId, to: targetEndpoint.boxId });
    return ok;
  }

  function role(state: State, boxId: string): "source" | "target" | "candidate" | undefined {
    const current = getDraft(state);
    if (!current) return undefined;
    if (current.from.boxId === boxId) return "source";
    if (current.to?.boxId === boxId) return "target";
    const candidate = defaultAnchorFor(boxId, current.from);
    const allowed =
      current.mode === "reattach" && current.end
        ? isAllowedForReattach(current.from, candidate, current.end)
        : isAllowed(current.from, candidate);
    return allowed ? "candidate" : undefined;
  }

  return {
    active,
    start,
    target,
    commit,
    cancel,
    keydown,
    pointerdown,
    startReattach,
    clickNode,
    role,
  };
}

export type AnchorConnect = ReturnType<typeof createAnchorConnect>;

export const anchorConnect = definePrimitive({
  name: "anchor-connect",
  options: {
    candidates: "value",
    canConnect: "value",
    point: "value",
    anchorPoint: "value",
    resolveTarget: "value",
    resolveStripAnchor: "value",
    defaultAnchor: "value",
    createDistance: "value",
    threshold: "number",
    disabled: "boolean",
    onConnect: "action",
    onCreateConnectedBox: "action",
    onReattach: "action",
    onDraftChange: "callback",
    label: "value",
    message: "value",
  },
  live: ["draft"],
  state: (options: AnchorConnectOptions): AnchorConnectState => ({
    draft: null,
    disabled: options.disabled ?? false,
  }),
  sync: (options) => ({
    disabled: options.disabled ?? false,
  }),
  api: (context) => {
    const candidateIds = (): readonly string[] => {
      const explicit = context.options().candidates;
      if (explicit) return explicit;
      const seen = new Set<string>();
      for (const part of context.parts()) {
        if (part.slot === "node" && part.key) seen.add(part.key);
      }
      return Array.from(seen);
    };

    const behavior = createAnchorConnect<AnchorConnectState>(context, {
      draft: "draft",
      candidates: candidateIds,
      connect: (from, to, details) => context.options().onConnect?.(from, to, details) !== false,
      canConnect: (from, to) => {
        const fn = context.options().canConnect;
        return fn ? fn(from, to) : from.boxId !== to.boxId;
      },
      point: (x, y) => {
        const fn = context.options().point;
        return fn ? fn(x, y) : { x, y };
      },
      anchorPoint: (endpoint) => context.options().anchorPoint?.(endpoint),
      resolveTarget: (pt, from, info) => context.options().resolveTarget?.(pt, from, info) ?? null,
      defaultAnchor: (boxId, from) => {
        const fn = context.options().defaultAnchor;
        return fn ? fn(boxId, from) : { boxId, rx: 0.5, ry: 0.5 };
      },
      createDistance: () => {
        const value = context.options().createDistance;
        if (typeof value === "function") return value();
        return value ?? DEFAULT_CREATE_DISTANCE;
      },
      canCreateBox: () => Boolean(context.options().onCreateConnectedBox),
      threshold: () => context.options().threshold ?? dragThreshold,
      disabled: () => context.store.get().disabled,
      onCreateConnectedBox: (from, pt, details) =>
        context.options().onCreateConnectedBox?.(from, pt, details),
      onReattach: (connectorId, end, to, details) =>
        context.options().onReattach?.(connectorId, end, to, details),
      onDraftChange: (draft, details) => context.options().onDraftChange?.(draft, details),
      label: (boxId) => context.options().label?.(boxId) ?? boxId,
      message: (msg, label) => {
        const fn = context.options().message;
        return fn ? fn(msg, label) : anchorConnectMessage(msg, label);
      },
      doc: () => context.element("root")?.ownerDocument,
    });

    function startFromStrip(
      event: PointerEvent,
      props: { id?: string; box: string; rx?: number; ry?: number },
      el: HTMLElement,
    ): void {
      const opts = context.options();
      const world = opts.point
        ? opts.point(event.clientX, event.clientY)
        : { x: event.clientX, y: event.clientY };
      const endpoint: AnchorEndpoint = opts.resolveStripAnchor
        ? opts.resolveStripAnchor(props.box, world, props)
        : { boxId: props.box, rx: props.rx ?? 0.5, ry: props.ry ?? 0.5 };
      behavior.pointerdown(event, endpoint, el);
    }

    return {
      ...behavior,
      connect: behavior,
      startFromStrip,
      candidateEntries: () =>
        candidateIds().map((boxId) => ({
          value: boxId,
          label: context.options().label?.(boxId) ?? boxId,
        })),
    };
  },
  slots: (slot) => ({
    root: slot({
      attrs: (state) => ({
        "data-disabled": state.disabled ? "" : undefined,
      }),
      live: live((state) => ({
        "data-connecting": state.draft ? state.draft.mode : undefined,
      })),
      on: {
        pointerdown: (event, { el, api }) => {
          if (event.target === el && api.active()) api.cancel();
        },
        keydown: (event, { api }) => api.keydown(event),
      },
    }),
    node: slot<{ value: string }>({
      props: { value: "key" },
      attrs: (state) => ({
        tabindex: state.disabled ? undefined : "0",
      }),
      live: live((state, { api, key }) => ({
        "data-connect": api.role(state, key),
      })),
      on: {
        click: (event, { api, key }) => {
          if (api.clickNode(key, event)) {
            event.stopPropagation();
          }
        },
        keydown: (event, { api }) => api.keydown(event),
      },
    }),
    "edge-strip": slot<{ id?: string; box: string; rx?: number; ry?: number }>({
      props: { id: "id", box: "string", rx: "number", ry: "number" },
      attrs: (state) => ({
        style: state.disabled ? undefined : "touch-action: none",
      }),
      on: {
        pointerdown: (event, { el, api, props }) => el && api.startFromStrip(event, props, el),
        click: (event) => event.stopPropagation(),
      },
    }),
    "endpoint-handle": slot<{
      id?: string;
      connector: string;
      end: "from" | "to";
      fixedBox: string;
      fixedRx?: number;
      fixedRy?: number;
    }>({
      props: {
        id: "id",
        connector: "string",
        end: "string",
        fixedBox: "string",
        fixedRx: "number",
        fixedRy: "number",
      },
      attrs: (state, { props }) => ({
        type: "button",
        tabindex: state.disabled ? undefined : "0",
        "data-endpoint": props.end,
        style: state.disabled ? undefined : "touch-action: none",
      }),
      on: {
        pointerdown: (event, { el, api, props }) =>
          el &&
          api.startReattach(
            event,
            props.connector,
            props.end,
            { boxId: props.fixedBox, rx: props.fixedRx ?? 0.5, ry: props.fixedRy ?? 0.5 },
            el,
          ),
      },
    }),
    preview: slot({
      attrs: () => ({ "aria-hidden": "true" }),
      live: live((state) => {
        const draft = state.draft;
        return {
          hidden: draft ? undefined : "",
          "data-mode": draft?.mode,
          "data-create-box": draft?.createBox ? "" : undefined,
          "data-has-target": draft?.to ? "" : undefined,
        };
      }),
    }),
  }),
  agent: {
    actions: ["start", "target", "commit", "cancel"],
    items: (api) => api.candidateEntries(),
  },
});
