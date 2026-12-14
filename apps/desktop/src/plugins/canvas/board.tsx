import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { CanvasRect, SnapGuide } from "@ui-sdk/core";
import {
  CanvasItems,
  CanvasItemsGuide,
  type CanvasFrame,
} from "../../renderer/primitives/canvas-items-react.tsx";
import {
  boundsOf,
  boundsToRect,
  cameraToViewport,
  CanvasSurface,
  CanvasSurfaceGrid,
  CanvasSurfaceShield,
  CanvasSurfaceWorld,
  FIT_PADDING,
  useCanvasSurfaceController,
  viewportToCamera,
  type Bounds,
} from "../../renderer/primitives/canvas-surface-react.tsx";
import {
  CARD_SIZE,
  type CanvasCamera,
  type CanvasOp,
  type CanvasSnapshot,
} from "../../canvas-records/contract.ts";
import { byOrder } from "../../canvas-records/order.ts";
import type { CanvasWrite } from "../../canvas-records/use-records.ts";
import { PROTOTYPE_CARD_TYPE } from "../../prototype/contract.ts";
import { boardActions } from "./board-actions.ts";
import { CanvasViewControls } from "./board-bar.tsx";
import { BoardToolbar } from "./board-toolbar.tsx";
import { CanvasDock } from "./canvas-dock.tsx";
import { CardFrame, CORNERS, type Corner, type Frame } from "./card-frame.tsx";
import { snapFrame, type Guide } from "./snap.ts";
import { useToolbarState } from "./toolbar-state.ts";

const BOARD = { board: true } as const;

export const defaultCamera: CanvasCamera = { x: -80, y: -80, zoom: 1 };

function boardKey(
  event: KeyboardEvent,
  selected: readonly string[],
  step: (direction: "undo" | "redo") => void,
  remove: () => void,
  open: (id: string) => void,
) {
  const command = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (command && (key === "z" || key === "y")) {
    event.preventDefault();
    step(key === "y" || event.shiftKey ? "redo" : "undo");
  } else if ((event.key === "Delete" || event.key === "Backspace") && selected.length) {
    event.preventDefault();
    remove();
  } else if (event.key === "Enter" && selected.length === 1) {
    event.preventDefault();
    open(selected[0]);
  }
}

function toSnapGuides(guides: readonly Guide[]): SnapGuide[] {
  return guides.map((guide) =>
    guide.axis === "x"
      ? { x1: guide.at, y1: guide.from, x2: guide.at, y2: guide.to }
      : { x1: guide.from, y1: guide.at, x2: guide.to, y2: guide.at },
  );
}

function near(card: Bounds, cull: CanvasRect): boolean {
  return (
    card.x + card.w > cull.left &&
    card.y + card.h > cull.top &&
    card.x < cull.right &&
    card.y < cull.bottom
  );
}

function framePatchFields(patch: {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}): Partial<Frame> {
  return {
    ...(patch.x !== undefined ? { x: Math.round(patch.x) } : {}),
    ...(patch.y !== undefined ? { y: Math.round(patch.y) } : {}),
    ...(patch.width !== undefined ? { w: Math.round(patch.width) } : {}),
    ...(patch.height !== undefined ? { h: Math.round(patch.height) } : {}),
  };
}

function otherBounds(allFrames: Record<string, CanvasFrame>, exclude: readonly string[]): Bounds[] {
  return Object.entries(allFrames)
    .filter(([other]) => !exclude.includes(other))
    .map(([, f]) => ({ x: f.x, y: f.y, w: f.width, h: f.height }));
}

function snapBoardMove(
  offset: { dx: number; dy: number },
  details: { keys: string[]; frames: Record<string, CanvasFrame>; zoom: number },
) {
  const start = details.keys[0] ? details.frames[details.keys[0]] : undefined;
  if (!start) return { dx: offset.dx, dy: offset.dy, guides: [] };
  const moved: Bounds = {
    x: Math.round(start.x + offset.dx),
    y: Math.round(start.y + offset.dy),
    w: start.width,
    h: start.height,
  };
  const snapped = snapFrame(
    moved,
    "move",
    otherBounds(details.frames, details.keys),
    details.zoom,
    "se",
  );
  return {
    dx: snapped.frame.x - start.x,
    dy: snapped.frame.y - start.y,
    guides: toSnapGuides(snapped.guides),
  };
}

function snapBoardResize(
  box: CanvasFrame,
  details: { key: string; handle: string; frames: Record<string, CanvasFrame>; zoom: number },
) {
  const corner: Corner =
    details.handle === "nw" ||
    details.handle === "ne" ||
    details.handle === "sw" ||
    details.handle === "se"
      ? details.handle
      : "se";
  const raw: Bounds = {
    x: Math.round(box.x),
    y: Math.round(box.y),
    w: Math.round(box.width),
    h: Math.round(box.height),
  };
  const snapped = snapFrame(
    raw,
    "resize",
    otherBounds(details.frames, [details.key]),
    details.zoom,
    corner,
  );
  return {
    x: snapped.frame.x,
    y: snapped.frame.y,
    width: snapped.frame.w,
    height: snapped.frame.h,
    guides: toSnapGuides(snapped.guides),
  };
}

function commitOps(
  cards: CanvasSnapshot["board"]["cards"],
  patches: Record<string, { x?: number; y?: number; width?: number; height?: number }>,
  details: { kind: string; keys: string[] },
): { label: string; ops: CanvasOp[] } | null {
  const ops: CanvasOp[] = [];
  for (const [id, patch] of Object.entries(patches)) {
    const current = cards[id];
    const fields = framePatchFields(patch);
    const changed: Record<string, number> = {};
    for (const [field, value] of Object.entries(fields)) {
      if (!current || current[field as "x" | "y" | "w" | "h"] !== value) {
        changed[field] = value;
      }
    }
    if (Object.keys(changed).length) ops.push({ op: "set", id, fields: changed });
  }
  if (!ops.length) return null;
  const verb = details.kind === "move" ? "Move" : "Resize";
  const single = details.keys.length === 1 ? cards[details.keys[0]] : undefined;
  const label = single ? `${verb} ${single.title}` : `${verb} ${details.keys.length} cards`;
  return { label, ops };
}

/** The board: cards you can add, move, resize, rename, restack, delete and arrange. */
export function Board({
  tabId,
  name,
  onRename,
  snapshot,
  camera,
  editable,
  active,
  onCamera,
  onOpen,
  promoting = false,
  onPromote,
  write,
  step,
}: {
  tabId: string;
  name: string;
  onRename: (name: string) => void;
  snapshot: CanvasSnapshot;
  camera: CanvasCamera;
  editable: boolean;
  active: boolean;
  onCamera: (camera: CanvasCamera) => void;
  onOpen: (id: string) => void;
  promoting?: boolean;
  onPromote?: (id: string) => void;
  write: CanvasWrite;
  step: (direction: "undo" | "redo") => void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const controller = useCanvasSurfaceController();
  const initialViewport = useMemo(() => cameraToViewport(camera), []);
  const cameraRef = useRef(camera);
  const [zoomPercent, setZoomPercent] = useState(() => Math.round(camera.zoom * 100));
  const pointerFocus = useRef(false);
  const [selected, setSelected] = useState<string[]>([]);
  const cards = snapshot.board.cards;
  const ordered = useMemo(
    () => Object.entries(cards).toSorted(([, a], [, b]) => byOrder(a.z, b.z)),
    [cards],
  );
  const order = useMemo(() => ordered.map(([id]) => id), [ordered]);
  const activeSelected = useMemo(
    () => order.filter((id) => selected.includes(id)),
    [order, selected],
  );
  const frames = useMemo(() => {
    const map: Record<string, CanvasFrame> = {};
    for (const [id, card] of ordered) {
      map[id] = { x: card.x, y: card.y, width: card.w, height: card.h };
    }
    return map;
  }, [ordered]);

  const view = (): Bounds => {
    const box = surface.current?.getBoundingClientRect();
    if (box && box.width > 0 && box.height > 0) {
      return { x: 0, y: 0, w: box.width, h: box.height };
    }
    const size = controller.size();
    return { x: 0, y: 0, w: size.width, h: size.height };
  };

  const actions = boardActions({
    cards,
    ordered,
    selected: activeSelected,
    getCamera: () => cameraRef.current,
    view,
    write,
    setSelected,
    focus: () => surface.current?.focus(),
  });

  const boardHistory = snapshot.history[""];
  const { toolbar, loaded: toolbarLoaded, save: saveToolbar } = useToolbarState();
  const singleSelectedId = activeSelected.length === 1 ? activeSelected[0] : undefined;
  const canPromoteSelected =
    Boolean(onPromote) &&
    Boolean(singleSelectedId && cards[singleSelectedId]?.type === PROTOTYPE_CARD_TYPE);

  return (
    <div className="canvas-board-view">
      <CanvasSurface
        ref={surface}
        className="canvas-surface"
        aria-label="Canvas board"
        controller={controller}
        defaultViewport={initialViewport}
        active={active}
        onViewportChange={(nextViewport) => {
          const next = viewportToCamera(nextViewport);
          cameraRef.current = next;
          const nextPercent = Math.round(next.zoom * 100);
          setZoomPercent((prev) => (prev === nextPercent ? prev : nextPercent));
          onCamera(next);
        }}
        onSurfacePress={(event) => {
          setSelected([]);
          // Plain left-drag over the empty mat clears selection; only Space+drag or middle-drag pans.
          if (event.button === 0 && !controller.isArmed()) event.preventDefault();
        }}
        onPointerDownCapture={() => {
          pointerFocus.current = true;
          queueMicrotask(() => {
            pointerFocus.current = false;
          });
        }}
        onKeyDown={(event) => {
          if (
            active &&
            editable &&
            !event.defaultPrevented &&
            !(event.target instanceof HTMLInputElement)
          ) {
            boardKey(event, activeSelected, step, actions.remove, onOpen);
          }
        }}
      >
        {({ cull }) => {
          const zoom = cameraRef.current.zoom;
          return (
            <>
              <CanvasSurfaceGrid className="canvas-grid">
                <CanvasSurfaceWorld className="canvas-layer">
                  <CanvasItems
                    aria-label="Board cards"
                    frames={frames}
                    order={order}
                    selected={activeSelected}
                    onSelectedChange={(next) => setSelected(next)}
                    editable={editable}
                    zoom={zoom}
                    handles={CORNERS}
                    min={{ width: CARD_SIZE.min, height: CARD_SIZE.min }}
                    max={{ width: CARD_SIZE.max, height: CARD_SIZE.max }}
                    getTitle={(id) => cards[id]?.title ?? ""}
                    onOpen={(id) => onOpen(id)}
                    onRename={(id, text) => {
                      const next = text.trim();
                      const prev = cards[id]?.title;
                      if (!next || !prev || next === prev) return;
                      void write(BOARD, `Rename ${prev}`, [
                        { op: "set", id, fields: { title: next } },
                      ]);
                    }}
                    onUndo={() => step("undo")}
                    onRedo={() => step("redo")}
                    canUndo={Boolean(boardHistory?.canUndo)}
                    canRedo={Boolean(boardHistory?.canRedo)}
                    snapMove={snapBoardMove}
                    snapResize={snapBoardResize}
                    onCommit={(patches, details) => {
                      const commit = commitOps(cards, patches, details);
                      if (commit) void write(BOARD, commit.label, commit.ops);
                    }}
                  >
                    {ordered.map(([id, card]) => (
                      <CardFrame
                        key={id}
                        id={id}
                        card={card}
                        tabId={tabId}
                        row={snapshot.cards[id]}
                        zoom={zoom}
                        visible={near(card, cull)}
                        selected={activeSelected.includes(id)}
                        editable={editable}
                        onFocusSelect={(focusId) => {
                          if (!pointerFocus.current) setSelected([focusId]);
                        }}
                        onOpen={onOpen}
                      />
                    ))}
                    <CanvasItemsGuide
                      id="board-guide-x"
                      axis="x"
                      index={0}
                      className="canvas-guide canvas-guide-x"
                    />
                    <CanvasItemsGuide
                      id="board-guide-y"
                      axis="y"
                      index={0}
                      className="canvas-guide canvas-guide-y"
                    />
                  </CanvasItems>
                </CanvasSurfaceWorld>
              </CanvasSurfaceGrid>
              <CanvasSurfaceShield className="canvas-shield" />
              {!ordered.length && <p className="canvas-empty">Add a card to start this canvas.</p>}
            </>
          );
        }}
      </CanvasSurface>
      <CanvasDock
        label="Board"
        stowed={toolbar.stowed}
        ready={toolbarLoaded}
        onStowedChange={(stowed) => saveToolbar({ stowed })}
      >
        {editable && (
          <BoardToolbar
            name={name}
            onRename={onRename}
            history={boardHistory}
            selected={activeSelected.length}
            onAdd={actions.addCard}
            onStep={step}
            onOpen={() => onOpen(activeSelected[0])}
            promoting={promoting}
            onPromote={
              canPromoteSelected && singleSelectedId && onPromote
                ? () => onPromote(singleSelectedId)
                : undefined
            }
            onRestack={actions.restack}
            onDelete={actions.remove}
          />
        )}
        <CanvasViewControls
          separated={editable}
          zoom={zoomPercent / 100}
          editable={editable && ordered.length > 0}
          fitTitle="Fit all cards"
          onZoom={(direction) => controller.zoomStep(direction, { reason: "trigger-press" })}
          onResetZoom={() => controller.resetZoom({ reason: "trigger-press" })}
          onFit={() => {
            const bounds = boundsOf(ordered.map(([, card]) => card));
            if (bounds) controller.fitTo(boundsToRect(bounds), undefined, { reason: "fit" });
            else
              controller.setViewport(
                cameraToViewport({ x: -FIT_PADDING, y: -FIT_PADDING, zoom: 1 }),
                { reason: "fit" },
              );
          }}
          onArrange={actions.tidy}
        />
      </CanvasDock>
    </div>
  );
}
