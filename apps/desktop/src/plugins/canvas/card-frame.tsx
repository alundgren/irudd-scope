import {
  CanvasItemsHandle,
  CanvasItemsItem,
  CanvasItemsTitleInput,
} from "../../renderer/primitives/canvas-items-react.tsx";
import { findCardType } from "./cards/registry.ts";
import { findCardView } from "./cards/views.ts";
import type { BoardCard, CanvasCardRow } from "../../canvas-records/contract.ts";

export type Frame = Pick<BoardCard, "x" | "y" | "w" | "h">;
/** The corner a resize drags; the opposite corner stays where it is. */
export type Corner = "nw" | "ne" | "sw" | "se";
export const CORNERS: readonly Corner[] = ["nw", "ne", "sw", "se"];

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
  onFocusSelect,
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
  onFocusSelect: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  return (
    <CanvasItemsItem
      value={id}
      role="group"
      aria-label={card.title}
      data-card-id={id}
      className={`canvas-card${selected ? " canvas-card-selected" : ""}`}
      onFocus={(event) => {
        if (event.target === event.currentTarget) onFocusSelect(id);
      }}
    >
      <div className="canvas-card-title">
        <span>{card.title}</span>
        <CanvasItemsTitleInput
          id={`${id}-title`}
          box={id}
          className="canvas-card-title-input"
          aria-label="Card title"
          maxLength={160}
        />
      </div>
      <div
        className="canvas-card-body"
        onDoubleClick={(event) => {
          event.stopPropagation();
          onOpen(id);
        }}
      >
        {visible && Math.min(card.w, card.h) * zoom >= PICTURE_PIXELS && (
          <Picture tabId={tabId} cardId={id} card={card} row={row} />
        )}
      </div>
      {selected &&
        editable &&
        CORNERS.map((corner) => (
          <CanvasItemsHandle
            key={corner}
            id={`${id}-${corner}`}
            box={id}
            handle={corner}
            className="canvas-card-resize"
            data-corner={corner}
            aria-label={`Resize ${card.title} ${corner}`}
          />
        ))}
    </CanvasItemsItem>
  );
}
