import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { bindDrag } from "@ui-sdk/core";
import { usePart, usePrimitive } from "@ui-sdk/react/primitive";
import { Trash2 } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import {
  anchorConnect,
  type AnchorConnectDraft,
  type AnchorEndpoint,
} from "../../../../renderer/primitives/anchor-connect.ts";
import {
  canvasItems,
  type CanvasItemsDraft,
} from "../../../../renderer/primitives/canvas-items.ts";
import {
  CanvasSurface,
  CanvasSurfaceGrid,
  CanvasSurfaceShield,
  CanvasSurfaceWorld,
  boundsOf,
  boundsToRect,
  cameraToViewport,
  useCanvasSurfaceController,
  viewportToCamera,
} from "../../../../renderer/primitives/canvas-surface-react.tsx";
import { CanvasViewControls } from "../../board-bar.tsx";
import type { CardEditorProps } from "../views.ts";
import {
  BOX_HANDLES,
  SECTION_HANDLES,
  stripAnchor,
  stripForId,
  type NodeEvents,
} from "./box-node.tsx";
import {
  BOX_KINDS,
  nameOf,
  type Area,
  type BoxKind,
  type BoxesContent,
  type ConnectorRecord,
} from "./contract.ts";
import type { LineEvents } from "./connector-layer.tsx";
import { ArrowControlsAt, KindPicker, UndoBar, hint } from "./controls.tsx";
import { DiagramLayer } from "./diagram-layer.tsx";
import { draftOps, withDraft, type Draft } from "./draft.ts";
import { editorKey } from "./editor-keys.ts";
import { deletion, orderAbove, toggleArrow, useLatest, useStable } from "./editor-tools.ts";
import {
  applyItemsDraft,
  commitFrameOps,
  connectorEnds,
  endpointPoint,
  framesOf,
  fromSnapGuide,
  snapBoxesMove,
  snapBoxesResize,
  titleStop,
  type DrawSession,
} from "./gestures.ts";
import {
  GRID,
  anchorAt,
  areas,
  boxes,
  contained,
  placement,
  resolve,
  snapEndpoint,
  snapGrid,
  titleWidth,
  type Guide,
  type Point,
} from "./geometry.ts";
import "./style.css";

const DOUBLE_CLICK = 400;
type Typing = { id: string; label: string };

/** The boxes and arrows editor: every finished gesture is one change to the card. */
export function BoxesEditor({
  content: raw,
  highlighted,
  editable,
  active,
  camera,
  onCamera,
  write,
  step,
  newId,
  onFlush,
  tools,
  viewTools,
}: CardEditorProps) {
  const content = raw as BoxesContent;
  const surface = useRef<HTMLDivElement>(null);
  const surfaceController = useCanvasSurfaceController();
  const viewport = useMemo(() => cameraToViewport(camera), [camera.x, camera.y, camera.zoom]);
  const liveViewportRef = useRef(viewport);
  liveViewportRef.current = viewport;

  const [draft, setDraft, draftRef] = useLatest<Draft>({});
  const [itemsDraft, setItemsDraft, itemsDraftRef] = useLatest<CanvasItemsDraft | null>(null);
  const [connectDraft, setConnectDraft, connectDraftRef] = useLatest<AnchorConnectDraft | null>(
    null,
  );
  const [titleGuides, setTitleGuides] = useState<Guide[]>([]);
  const [titleDragging, setTitleDragging] = useState(false);
  const stopTitleDragRef = useRef<(() => void) | null>(null);
  const drawRef = useRef<DrawSession | null>(null);
  const [selected, setSelected, selectedRef] = useLatest<string | undefined>(undefined);
  const [typing, setTyping, typingRef] = useLatest<Typing | undefined>(undefined);
  const [labeling, setLabeling, labelingRef] = useLatest<string | undefined>(undefined);
  const [details, setDetails] = useState<string>();
  const [drawingSection, setDrawingSection] = useState(false);
  const [undoBar, setUndoBar] = useState<string>();
  const lastClick = useRef({ id: "", time: 0 });

  const baseContent = useMemo(() => withDraft(content, draft), [content, draft]);
  const frames = useMemo(() => framesOf(baseContent), [baseContent]);
  const boxIds = useMemo(() => boxes(baseContent).map(([id]) => id), [baseContent]);
  const view = useMemo(
    () => applyItemsDraft(baseContent, itemsDraft, drawRef.current),
    [baseContent, itemsDraft],
  );
  const latest = useRef({ content, baseContent, view, camera });
  latest.current = { content, baseContent, view, camera };

  useEffect(() => {
    if (!undoBar) return;
    const timer = setTimeout(() => setUndoBar(undefined), 6000);
    return () => clearTimeout(timer);
  }, [undoBar]);
  useEffect(() => {
    if (selected && !view[selected]) setSelected(undefined);
  }, [view, selected]);
  useEffect(
    () => () => {
      stopTitleDragRef.current?.();
      stopTitleDragRef.current = null;
      commit(typingRef.current?.label ?? "Edit text");
    },
    [],
  );
  useEffect(() => onFlush(finishTyping), [onFlush]);
  useEffect(() => {
    if (!editable) finishTyping();
  }, [editable]);

  const zOrder = () => orderAbove(latest.current.view);

  function toContent(clientX: number, clientY: number): Point {
    const box = surface.current?.getBoundingClientRect();
    const vp = liveViewportRef.current;
    return {
      x: (clientX - (box?.left ?? 0) - vp.x) / vp.zoom,
      y: (clientY - (box?.top ?? 0) - vp.y) / vp.zoom,
    };
  }

  function commit(label: string, next = draftRef.current) {
    const ops = draftOps(latest.current.content, next);
    if (ops.length) write(label, ops);
    setDraft({});
  }

  function finishTyping() {
    if (typingRef.current) commit(typingRef.current.label);
    if (labelingRef.current) commit("Label connector");
    setTyping(undefined);
    setLabeling(undefined);
  }

  function startTyping(id: string) {
    const record = latest.current.view[id];
    if (!record || record.type === "connector") return;
    setSelected(id);
    setTyping({
      id,
      label: record.type === "section" ? `Rename ${nameOf(record)}` : `Edit ${nameOf(record)}`,
    });
  }

  function createConnectedBox(from: AnchorEndpoint, point: Point): boolean {
    const { content, camera } = latest.current;
    const source = content[from.boxId];
    if (source?.type !== "box") return false;
    const ghost = placement(source, point, camera.zoom);
    if (!ghost) return false;
    const z = zOrder();
    const id = newId();
    const box = { type: "box" as const, ...ghost.rect, z: z() };
    const middle: AnchorEndpoint = {
      boxId: id,
      rx: 0.5,
      ry: 0.5,
      x: box.x + box.w / 2,
      y: box.y + box.h / 2,
    };
    const [start, end] = connectorEnds(from, middle, { ...content, [id]: box });
    setDraft({ [id]: box, [newId()]: { type: "connector", from: start, to: end, z: z() } });
    setSelected(id);
    setTyping({ id, label: `Add box after ${nameOf(source)}` });
    return true;
  }

  const items = usePrimitive(canvasItems, {
    frames,
    selected: selected && frames[selected] ? [selected] : [],
    multiple: false,
    editable,
    zoom: camera.zoom,
    nudgeWithPlainArrows: true,
    nudgeStep: GRID,
    largeNudgeStep: GRID * 5,
    min: { width: GRID, height: GRID },
    minDrawSize: { width: GRID, height: GRID },
    handles: (id) =>
      latest.current.baseContent[id]?.type === "section" ? SECTION_HANDLES : BOX_HANDLES,
    group: (id) => {
      const record = latest.current.baseContent[id];
      return record?.type === "section"
        ? [id, ...contained(id, record, latest.current.baseContent)]
        : [id];
    },
    label: (id) => {
      const record = latest.current.baseContent[id];
      return record && record.type !== "connector" ? nameOf(record) : id;
    },
    snapMove: (offset, info) => snapBoxesMove(offset, info.keys, info.frames, info.zoom),
    snapResize: (box, info) => snapBoxesResize(box, info, drawRef.current),
    onSelectedChange: (next) => {
      const id = next[0];
      if (id) {
        finishTyping();
        setSelected(id);
        setDetails(undefined);
      } else if (
        selectedRef.current &&
        latest.current.baseContent[selectedRef.current]?.type !== "connector"
      ) {
        setSelected(undefined);
      }
    },
    onDraftChange: (nextDraft) => {
      if (nextDraft && (typingRef.current || labelingRef.current)) finishTyping();
      setItemsDraft(nextDraft);
    },
    onCommit: (patches, details) => {
      if (details.kind === "draw") {
        const key = details.keys[0];
        const patch = key ? patches[key] : undefined;
        const draw = drawRef.current;
        drawRef.current = null;
        if (!key || !patch || !draw || draw.id !== key) return;
        const record: Area = {
          ...draw.record,
          x: Math.round(patch.x!),
          y: Math.round(patch.y!),
          w: Math.max(GRID, Math.round(patch.width!)),
          h: Math.max(GRID, Math.round(patch.height!)),
        };
        commit(record.type === "section" ? "Add section" : "Add box", { [key]: record });
        setSelected(key);
        return;
      }
      const ops = commitFrameOps(latest.current.content, patches);
      if (!ops.length) return;
      const primary = latest.current.content[details.keys[0]] as Area | undefined;
      const name = primary ? nameOf(primary) : "Box";
      write(details.kind === "move" ? `Move ${name}` : `Resize ${name}`, ops);
    },
    onOpen: (id) => {
      if (editable) startTyping(id);
    },
    onUndo: () => step("undo"),
    onRedo: () => step("redo"),
  });

  // BoxesEditor owns multiline text editing + KindPicker, so hand off CanvasItems inline edit triggers.
  useEffect(() => {
    if (!items.state.editing) return;
    const id = items.state.editing;
    items.api.cancelEdit();
    if (editable) startTyping(id);
  }, [items.state.editing]);

  const connect = usePrimitive(anchorConnect, {
    candidates: boxIds,
    disabled: !editable,
    point: toContent,
    anchorPoint: (endpoint) => endpointPoint(endpoint, latest.current.view),
    resolveStripAnchor: (boxId, world, props) => {
      const box = latest.current.view[boxId];
      const strip = stripForId(props.id);
      if (box?.type === "box" && strip) {
        const at = stripAnchor(box, strip, world);
        return { boxId, ...at, ...resolve({ id: boxId, ...at }, box) };
      }
      return { boxId, rx: props.rx ?? 0.5, ry: props.ry ?? 0.5, x: world.x, y: world.y };
    },
    resolveTarget: (world, _from, context) => {
      const { view, camera } = latest.current;
      const raw = anchorAt(world, view, camera.zoom);
      if (!raw.id) return null;
      const hit = context.mode === "reattach" ? snapEndpoint(raw, world, view, camera.zoom) : raw;
      return hit.id ? { boxId: hit.id, rx: hit.rx, ry: hit.ry, x: hit.x, y: hit.y } : null;
    },
    defaultAnchor: (boxId) => {
      const box = latest.current.view[boxId];
      return box?.type === "box"
        ? { boxId, rx: 0.5, ry: 0.5, x: box.x + box.w / 2, y: box.y + box.h / 2 }
        : { boxId, rx: 0.5, ry: 0.5 };
    },
    createDistance: () => 30 / latest.current.camera.zoom,
    label: (boxId) => {
      const record = latest.current.view[boxId];
      return record && record.type !== "connector" ? nameOf(record) : boxId;
    },
    onDraftChange: (next) => {
      if (next && (typingRef.current || labelingRef.current)) finishTyping();
      setConnectDraft(next);
    },
    onConnect: (from, to) => {
      const { content } = latest.current;
      const fromBox = content[from.boxId];
      const toBox = content[to.boxId];
      if (fromBox?.type !== "box" || toBox?.type !== "box") return false;
      const [start, end] = connectorEnds(from, to, content);
      const id = newId();
      commit(`Connect ${nameOf(fromBox)} to ${nameOf(toBox)}`, {
        [id]: { type: "connector", from: start, to: end, z: zOrder()() },
      });
      setSelected(id);
      return true;
    },
    onCreateConnectedBox: (from, point) => createConnectedBox(from, point),
    onReattach: (connectorId, end, target) => {
      const connector = latest.current.content[connectorId];
      if (connector?.type !== "connector") return false;
      commit("Reattach connector", {
        [connectorId]: { ...connector, [end]: { id: target.boxId, rx: target.rx, ry: target.ry } },
      });
      return true;
    },
  });

  function cancel() {
    connect.api.cancel();
    stopTitleDragRef.current?.();
    stopTitleDragRef.current = null;
    setTitleDragging(false);
    setTitleGuides([]);
    setItemsDraft(null);
    drawRef.current = null;
    setDraft({});
    lastClick.current = { id: "", time: 0 };
  }

  function startTitleDrag(event: ReactPointerEvent, id: string) {
    if (event.button !== 0 || !editable) return;
    const section = latest.current.view[id];
    const el = surface.current;
    if (section?.type !== "section" || !el) return;
    event.preventDefault();
    finishTyping();
    stopTitleDragRef.current?.();
    const start = toContent(event.clientX, event.clientY);
    const original = section.title ?? 0;
    const travel = Math.max(0, section.w - titleWidth(section) - 80);
    let moved = false;
    setTitleDragging(true);

    stopTitleDragRef.current = bindDrag(el, event.nativeEvent, {
      threshold: 0,
      cancelOnEscape: true,
      onMove(sample) {
        const dx = toContent(sample.x, sample.y).x - start.x;
        moved = moved || Math.abs(dx) * latest.current.camera.zoom >= 5;
        const stop = titleStop(
          travel ? Math.max(0, Math.min(1, original + dx / travel)) : 0,
          travel,
        );
        const current = latest.current.content[id];
        if (current?.type !== "section") return;
        setDraft({ [id]: { ...current, title: stop.position } });
        setTitleGuides(stop.middle ? [{ axis: "x", at: current.x + current.w / 2 }] : []);
      },
      onEnd(_upEvent, canceled) {
        stopTitleDragRef.current = null;
        setTitleDragging(false);
        setTitleGuides([]);
        if (canceled || !moved) return setDraft({});
        const current = latest.current.content[id];
        commit(`Move title of ${current ? nameOf(current) : "Section"}`);
      },
    });
  }

  const node: NodeEvents = {
    select(event, id) {
      event.stopPropagation();
      event.preventDefault();
      finishTyping();
      setSelected(id);
      setDetails(undefined);
    },
    open(id) {
      if (editable) startTyping(id);
    },
    title: startTitleDrag,
    text(id, text) {
      const record = draftRef.current[id] ?? latest.current.content[id];
      setDraft({ ...draftRef.current, [id]: { ...(record as Area), text: text || undefined } });
    },
    finishText: finishTyping,
  };

  const line: LineEvents = {
    select(event, id) {
      event.stopPropagation();
      event.preventDefault();
      finishTyping();
      setSelected(id);
      const now = Date.now();
      if (editable && lastClick.current.id === id && now - lastClick.current.time < DOUBLE_CLICK) {
        setLabeling(id);
        setDetails(id);
        lastClick.current = { id: "", time: 0 };
      } else lastClick.current = { id, time: now };
    },
    label(id, text) {
      const record = draftRef.current[id] ?? latest.current.content[id];
      setDraft({
        ...draftRef.current,
        [id]: { ...(record as ConnectorRecord), label: text || undefined },
      });
    },
    finishLabel: finishTyping,
  };

  function handleSurfacePointerDownCapture(event: ReactPointerEvent) {
    const activeConnect = connectDraftRef.current;
    if (!activeConnect || activeConnect.mode !== "click" || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const p = toContent(event.clientX, event.clientY);
    const { view, camera } = latest.current;
    const hit = anchorAt(p, view, camera.zoom);
    if (hit.id && hit.id !== activeConnect.from.boxId) {
      connect.api.clickNode(hit.id, event.nativeEvent);
      return;
    }
    const fromPt = endpointPoint(activeConnect.from, view);
    connect.api.cancel();
    if (!hit.id && Math.hypot(p.x - fromPt.x, p.y - fromPt.y) > 30 / camera.zoom) {
      createConnectedBox(activeConnect.from, p);
    }
  }

  function handleSurfacePress(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary) return;
    if (connectDraftRef.current || itemsDraftRef.current || titleDragging) {
      event.preventDefault();
      return;
    }
    surface.current?.focus({ preventScroll: true });
    setSelected(undefined);
    setDetails(undefined);
    if (typingRef.current || labelingRef.current) {
      finishTyping();
      event.preventDefault();
      return;
    }
    if (!editable || !surface.current) return;
    const rawStart = toContent(event.clientX, event.clientY);
    const snappedStart = { x: snapGrid(rawStart.x), y: snapGrid(rawStart.y) };
    const id = newId();
    const record: Area = drawingSection
      ? { type: "section", ...snappedStart, w: GRID, h: GRID, text: "Section", z: zOrder()() }
      : { type: "box", ...snappedStart, w: GRID, h: GRID, z: zOrder()() };
    drawRef.current = { id, rawStart, snappedStart, record };
    setDrawingSection(false);
    // Start draw before preventing default so CanvasItems accepts the press and CanvasSurface skips panning.
    items.api.startDraw(event, id, rawStart, surface.current);
    event.preventDefault();
  }

  function remove() {
    const id = selectedRef.current;
    if (!id || !latest.current.view[id]) return;
    const gone = deletion(latest.current.view, id);
    commit(gone.label, Object.fromEntries(gone.ids.map((other) => [other, null])));
    setSelected(undefined);
    setUndoBar(gone.text);
  }

  function nudge(id: string, dx: number, dy: number) {
    const area = latest.current.view[id];
    if (!area || area.type === "connector") return;
    const ids = area.type === "section" ? [id, ...contained(id, area, latest.current.view)] : [id];
    const moved = (other: string) => {
      const item = latest.current.view[other] as Area;
      return { ...item, x: item.x + dx, y: item.y + dy };
    };
    commit(`Move ${nameOf(area)}`, Object.fromEntries(ids.map((other) => [other, moved(other)])));
  }

  function handleFit() {
    const b = boundsOf(
      areas(latest.current.view).map(([, a]) => ({ x: a.x, y: a.y, w: a.w, h: a.h })),
    );
    if (b) surfaceController.fitTo(boundsToRect(b));
    else
      surfaceController.setViewport(cameraToViewport({ x: 0, y: 0, zoom: 1 }), { reason: "fit" });
  }

  const nodeEvents = useStable(node);
  const lineEvents = useStable(line);
  const typed = typing ? (view[typing.id] as Area | undefined) : undefined;
  const chosen = selected ? view[selected] : undefined;
  const busy = Boolean(itemsDraft || connectDraft || titleDragging);
  const drawingId = itemsDraft?.kind === "draw" ? itemsDraft.draft.key : undefined;
  const guides = useMemo<Guide[]>(
    () => (itemsDraft?.guides.length ? itemsDraft.guides.map(fromSnapGuide) : titleGuides),
    [itemsDraft, titleGuides],
  );
  const tip = hint({
    editable,
    drawingSection,
    connectDraft,
    busy,
    typing: !!typing,
    labeling: !!labeling,
    selected,
    content: view,
  });

  const connectLayer = usePart(
    connect,
    "root",
    {},
    {
      className: "boxes-connect-root",
      "aria-label": "Diagram connectors",
      children: (
        <>
          <DiagramLayer
            view={view}
            content={latest.current.content}
            selected={selected}
            typing={editable ? typing?.id : undefined}
            labeling={editable ? labeling : undefined}
            connectDraft={connectDraft}
            drawingId={drawingId}
            guides={guides}
            highlighted={highlighted}
            zoom={camera.zoom}
            editable={editable}
            interactive={true}
            node={nodeEvents}
            line={lineEvents}
          />
          {editable && typed?.type === "box" && !busy && (
            <KindPicker
              style={{ left: typed.x, top: typed.y + typed.h }}
              current={typed.kind ?? "box"}
              onPick={(kind: BoxKind) => {
                const label = typing!.label.startsWith("Add")
                  ? typing!.label
                  : `Change ${nameOf(typed)} to ${BOX_KINDS.find((k) => k.id === kind)!.label}`;
                commit(label, {
                  ...draftRef.current,
                  [typing!.id]: { ...typed, kind: kind === "box" ? undefined : kind },
                });
                setTyping(undefined);
                surface.current?.focus({ preventScroll: true });
              }}
            />
          )}
          {editable && chosen?.type === "connector" && details === selected && !busy && (
            <ArrowControlsAt
              connector={chosen}
              view={view}
              onToggle={(end) => {
                const toggled = toggleArrow(chosen, end);
                commit(toggled.label, { [selected!]: { ...chosen, [end]: toggled.value } });
              }}
            />
          )}
        </>
      ),
    },
    "div",
  );

  const itemsLayer = usePart(
    items,
    "root",
    {},
    {
      className: "boxes-items-root",
      "aria-label": "Diagram items",
      children: connectLayer,
    },
    "div",
  );

  const viewControls = (
    <CanvasViewControls
      separated={viewTools !== undefined}
      zoom={camera.zoom}
      fitTitle="Fit diagram"
      onZoom={(direction) => surfaceController.zoomStep(direction, { reason: "trigger-press" })}
      onResetZoom={() => surfaceController.resetZoom({ reason: "trigger-press" })}
      onFit={handleFit}
    />
  );

  return (
    <div className="boxes-editor" style={{ "--boxes-zoom": camera.zoom } as CSSProperties}>
      {editable &&
        tools &&
        createPortal(
          <div className="boxes-tools" role="group" aria-label="Diagram">
            <Button
              size="xs"
              variant={drawingSection ? "default" : "ghost"}
              aria-pressed={drawingSection}
              title="Draw a section"
              onClick={() => {
                finishTyping();
                setSelected(undefined);
                setDrawingSection(!drawingSection);
              }}
            >
              Section
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Delete selected"
              title="Delete selected"
              disabled={!chosen}
              onClick={remove}
            >
              <Trash2 />
            </Button>
          </div>,
          tools,
        )}
      {viewTools !== undefined ? viewTools && createPortal(viewControls, viewTools) : null}
      <CanvasSurface
        ref={surface}
        className={`boxes-surface${editable ? " boxes-surface-edit" : ""}`}
        aria-label="Diagram canvas"
        title={tip}
        aria-description={tip}
        viewport={viewport}
        onViewportChange={(next) => {
          liveViewportRef.current = next;
          onCamera(viewportToCamera(next));
        }}
        active={active}
        controller={surfaceController}
        onSurfacePress={handleSurfacePress}
        onPointerDownCapture={handleSurfacePointerDownCapture}
        onKeyDown={(event) => {
          if (event.defaultPrevented) return;
          editorKey(event, {
            editable,
            busy,
            record: selected ? view[selected] : undefined,
            cancel,
            step,
            open: () => {
              if (view[selected!]?.type !== "connector") return startTyping(selected!);
              setLabeling(selected);
              setDetails(selected);
            },
            nudge: (dx, dy) => nudge(selected!, dx, dy),
            remove,
          });
        }}
      >
        <CanvasSurfaceGrid className="boxes-grid" />
        <CanvasSurfaceWorld className="canvas-layer">{itemsLayer}</CanvasSurfaceWorld>
        <CanvasSurfaceShield className="boxes-shield" />
        {!Object.keys(view).length && (
          <p className="canvas-empty">{editable ? "Drag to draw a box" : "Empty diagram"}</p>
        )}
      </CanvasSurface>
      {undoBar && (
        <UndoBar text={undoBar} onUndo={() => step("undo")} onClose={() => setUndoBar(undefined)} />
      )}
      {viewTools === undefined && viewControls}
    </div>
  );
}
