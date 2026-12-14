import type { Bounds } from "../../renderer/primitives/canvas-surface.ts";
import { CARD_SIZE } from "../../canvas-records/contract.ts";

/** Snapping reaches this far on screen, whatever the zoom. */
export const SNAP_PIXELS = 6;

export type Guide = { axis: "x" | "y"; at: number; from: number; to: number };
type Axis = "x" | "y";

const span = (frame: Bounds, axis: Axis) =>
  axis === "x" ? ([frame.x, frame.w] as const) : ([frame.y, frame.h] as const);
const lines = (frame: Bounds, axis: Axis) => {
  const [start, size] = span(frame, axis);
  return [start, start + size / 2, start + size];
};

type Match = { delta: number; at: number; other: Bounds };

/** The smallest move that lines one of `moving` up with an edge or center of another card. */
function closest(moving: number[], others: readonly Bounds[], axis: Axis, reach: number) {
  let best: Match | undefined;
  for (const other of others)
    for (const target of lines(other, axis))
      for (const line of moving) {
        const delta = target - line;
        if (Math.abs(delta) <= reach && (!best || Math.abs(delta) < Math.abs(best.delta)))
          best = { delta, at: target, other };
      }
  return best;
}

function guide(axis: Axis, match: Match, frame: Bounds): Guide {
  // A line at a fixed x runs down across both cards, and one at a fixed y runs across them.
  const across: Axis = axis === "x" ? "y" : "x";
  const [start, size] = span(frame, across);
  const [otherStart, otherSize] = span(match.other, across);
  return {
    axis,
    at: match.at,
    from: Math.min(start, otherStart),
    to: Math.max(start + size, otherStart + otherSize),
  };
}

/**
 * Snaps `next` along one axis and returns the card it lined up with. `leading` says a resize
 * drags the card's start on this axis: its west or north edge.
 */
function snapAxis(
  next: Bounds,
  axis: Axis,
  kind: "move" | "resize",
  leading: boolean,
  others: readonly Bounds[],
  reach: number,
): Match | undefined {
  const size = axis === "x" ? "w" : "h";
  const start = next[axis];
  const moving = kind === "move" ? lines(next, axis) : [leading ? start : start + next[size]];
  const match = closest(moving, others, axis, reach);
  if (!match) return undefined;
  const delta = Math.round(match.delta);
  if (kind === "move") {
    next[axis] = start + delta;
    return match;
  }
  // A snap never makes a card smaller or larger than a card may be.
  const sized = next[size] + (leading ? -delta : delta);
  if (sized < CARD_SIZE.min || sized > CARD_SIZE.max) return undefined;
  if (leading) next[axis] = start + delta;
  next[size] = sized;
  return match;
}

/**
 * Lines a moved or resized card up with nearby cards' edges and centers. A move snaps the
 * whole card; a resize snaps only the two edges that meet at the dragged `corner`.
 */
export function snapFrame(
  frame: Bounds,
  kind: "move" | "resize",
  others: readonly Bounds[],
  zoom: number,
  corner: "nw" | "ne" | "sw" | "se" = "se",
): { frame: Bounds; guides: Guide[] } {
  const reach = SNAP_PIXELS / zoom;
  const next = { ...frame };
  const guides: Guide[] = [];
  for (const axis of ["x", "y"] as const) {
    const leading = axis === "x" ? corner.endsWith("w") : corner.startsWith("n");
    const match = snapAxis(next, axis, kind, leading, others, reach);
    if (match) guides.push(guide(axis, match, next));
  }
  return { frame: next, guides };
}
