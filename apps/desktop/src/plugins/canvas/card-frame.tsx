import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { findCardType } from "./cards/registry.ts";
import { findCardView } from "./cards/views.ts";
import { CARD_SIZE, type BoardCard, type CanvasCardRow } from "./contract.ts";

export type Frame = Pick<BoardCard, "x" | "y" | "w" | "h">;
/** The corner a resize drags; the opposite corner stays where it is. */
export type Corner = "nw" | "ne" | "sw" | "se";
const CORNERS: readonly Corner[] = ["nw", "ne", "sw", "se"];
type Gesture = {
  kind: "move" | "resize";
  corner: Corner;
  startX: number;
  startY: number;
  frame: Frame;
  dragging: boolean;
};

const cardSize = (value: number) => Math.min(CARD_SIZE.max, Math.max(CARD_SIZE.min, value));

/** The frame after dragging `corner` by dx and dy; the opposite corner stays in place. */
function resized(start: Frame, corner: Corner, dx: number, dy: number): Frame {
  const west = corner.endsWith("w");
  const north = corner.startsWith("n");
  const w = cardSize(start.w + (west ? -dx : dx));
  const h = cardSize(start.h + (north ? -dy : dy));
  return {
    x: west ? start.x + start.w - w : start.x,
    y: north ? start.y + start.h - h : start.y,
    w,
    h,
  };
}

/**
 * What a finished gesture changed, or undefined when the card is where the gesture found it.
 * The comparison is with the frame the gesture started from, so a card that someone else moved
 * meanwhile keeps the coordinates this gesture did not drag.
 */
function changedFields(
  { kind, corner, frame: start }: Gesture,
  moved: Frame,
): Partial<Frame> | undefined {
  if (kind === "move")
    return moved.x !== start.x || moved.y !== start.y ? { x: moved.x, y: moved.y } : undefined;
  if (moved.w === start.w && moved.h === start.h) return undefined;
  // Only a west or north corner moves the card's origin.
  return {
    w: moved.w,
    h: moved.h,
    ...(corner.endsWith("w") && moved.x !== start.x ? { x: moved.x } : {}),
    ...(corner.startsWith("n") && moved.y !== start.y ? { y: moved.y } : {}),
  };
}

/** Below this many screen pixels a card shows only its title. */
const PICTURE_PIXELS = 80;

function Picture({
  tabId,
  cardId,
  card,
  row,
}: {
  tabId: string;
  cardId: string;
  card: BoardCard;
  row: CanvasCardRow | undefined;
}) {
  const view = findCardView(card.type);
  if (!view || !findCardType(card.type))
    return <span className="canvas-card-empty">Needs a newer Scope</span>;
  if (!row) return null;
  return <view.Picture tabId={tabId} cardId={cardId} version={row.version} content={row.content} />;
}

function TitleInput({ title, onDone }: { title: string; onDone: (title: string) => void }) {
  return (
    <input
      className="canvas-card-title-input"
      aria-label="Card title"
      defaultValue={title}
      autoFocus
      maxLength={160}
      onPointerDown={(event) => event.stopPropagation()}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          event.currentTarget.value = title;
          event.currentTarget.blur();
        }
      }}
      onBlur={(event) => onDone(event.currentTarget.value.trim())}
    />
  );
}

/** One card on the board: its frame, title and read-only picture. */
export function CardFrame({
  tabId,
  id,
  card,
  row,
  zoom,
  visible,
  selected,
  editable,
  onSelect,
  adjust,
  onGestureEnd,
  onFrame,
  onRename,
  onOpen,
}: {
  tabId: string;
  id: string;
  card: BoardCard;
  row: CanvasCardRow | undefined;
  zoom: number;
  /** False when the card is far outside the view, so its picture is not drawn. */
  visible: boolean;
  selected: boolean;
  editable: boolean;
  onSelect: (id: string, additive: boolean) => void;
  /** Snaps a frame while it is dragged; `free` turns snapping off. */
  adjust: (
    id: string,
    frame: Frame,
    kind: "move" | "resize",
    free: boolean,
    corner: Corner,
  ) => Frame;
  onGestureEnd: () => void;
  /** Sends only what the gesture changed: x and y for a move, the dragged edges for a resize. */
  onFrame: (id: string, fields: Partial<Frame>, label: string) => void;
  onRename: (id: string, title: string) => void;
  onOpen: (id: string) => void;
}) {
  const [moving, setMoving] = useState<Frame>();
  const [renaming, setRenaming] = useState(false);
  const gesture = useRef<Gesture>(undefined);
  const frame = moving ?? card;

  function start(kind: Gesture["kind"], event: ReactPointerEvent, corner: Corner = "se") {
    if (event.button !== 0) return;
    event.stopPropagation();
    // Grips exist only on a selected card, so Shift on one must not toggle the card off.
    onSelect(id, kind === "move" && event.shiftKey);
    if (!editable) return;
    gesture.current = {
      kind,
      corner,
      startX: event.clientX,
      startY: event.clientY,
      // Copy only the frame, so a drag never sends back an old title or stacking key.
      frame: { x: card.x, y: card.y, w: card.w, h: card.h },
      dragging: kind === "resize",
    };
    // A grip is small, so it holds the pointer from the press; a fast drag would leave it first.
    if (kind === "resize") event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event: ReactPointerEvent) {
    const current = gesture.current;
    if (!current) return;
    // Capture only once the pointer really moves, so clicks and double-clicks still reach the title.
    if (!current.dragging) {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < 3) return;
      current.dragging = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    const dx = Math.round((event.clientX - current.startX) / zoom);
    const dy = Math.round((event.clientY - current.startY) / zoom);
    const start = current.frame;
    const raw =
      current.kind === "move"
        ? { ...start, x: start.x + dx, y: start.y + dy }
        : resized(start, current.corner, dx, dy);
    setMoving(adjust(id, raw, current.kind, event.ctrlKey || event.metaKey, current.corner));
  }
  function end() {
    const current = gesture.current;
    gesture.current = undefined;
    onGestureEnd();
    if (!current || !moving) return setMoving(undefined);
    const fields = changedFields(current, moving);
    if (fields) onFrame(id, fields, `${current.kind === "move" ? "Move" : "Resize"} ${card.title}`);
    setMoving(undefined);
  }
  function cancel() {
    gesture.current = undefined;
    onGestureEnd();
    setMoving(undefined);
  }

  return (
    <div
      role="group"
      aria-label={card.title}
      data-card-id={id}
      tabIndex={0}
      className={`canvas-card${selected ? " canvas-card-selected" : ""}`}
      style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h }}
      onPointerDown={(event) => start("move", event)}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={cancel}
      onFocus={(event) => event.target === event.currentTarget && onSelect(id, false)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && gesture.current) {
          event.stopPropagation();
          cancel();
        }
        if (event.key === "F2" && editable) setRenaming(true);
      }}
    >
      <div className="canvas-card-title" onDoubleClick={() => editable && setRenaming(true)}>
        {renaming ? (
          <TitleInput
            title={card.title}
            onDone={(title) => {
              setRenaming(false);
              if (title && title !== card.title) onRename(id, title);
            }}
          />
        ) : (
          <span>{card.title}</span>
        )}
      </div>
      <div className="canvas-card-body" onDoubleClick={() => onOpen(id)}>
        {visible && Math.min(frame.w, frame.h) * zoom >= PICTURE_PIXELS && (
          <Picture tabId={tabId} cardId={id} card={card} row={row} />
        )}
      </div>
      {selected &&
        editable &&
        CORNERS.map((corner) => (
          <div
            key={corner}
            className="canvas-card-resize"
            data-corner={corner}
            aria-hidden="true"
            // A grip holds the pointer, and its move, up and cancel events bubble to the card.
            onPointerDown={(event) => start("resize", event, corner)}
          />
        ))}
    </div>
  );
}
