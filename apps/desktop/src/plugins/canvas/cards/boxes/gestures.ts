import type { ResizeHandle, SnapGuide } from "@ui-sdk/core";
import type {
  AnchorConnectDraft,
  AnchorEndpoint,
} from "../../../../renderer/primitives/anchor-connect.ts";
import type {
  CanvasFrame,
  CanvasFramePatch,
  CanvasItemsDraft,
} from "../../../../renderer/primitives/canvas-items.ts";
import type { CanvasOp } from "../../../../canvas-records/contract.ts";
import type { Anchor, Area, BoxRecord, BoxesContent } from "./contract.ts";
import {
  GRID,
  areas,
  facingAnchors,
  placement,
  resolve,
  snapDraw,
  snapMove,
  snapResize,
  type Guide,
  type Point,
} from "./geometry.ts";

export type DrawSession = { id: string; rawStart: Point; snappedStart: Point; record: Area };

/** Snaps a section title to the start, middle or end of its border. */
export function titleStop(position: number, travel: number) {
  if (travel <= 0) return { position: 0, middle: false };
  for (const target of [0, 0.5, 1])
    if (Math.abs(position - target) * travel <= (target === 0.5 ? 28 : 12))
      return { position: target, middle: target === 0.5 };
  return { position, middle: false };
}

/** The dashed box a connect drag into empty space would add, with its guide lines. */
export function ghostOfConnect(
  draft: AnchorConnectDraft | null,
  content: BoxesContent,
  zoom: number,
) {
  if (!draft || draft.mode === "reattach" || !draft.createBox) return undefined;
  const source = content[draft.from.boxId];
  return source?.type === "box" ? placement(source, draft.point, zoom) : undefined;
}

/** Where a new connector ends on a box: the facing side when it was dropped on the middle. */
export function connectorEnds(
  from: AnchorEndpoint,
  to: AnchorEndpoint,
  content: BoxesContent,
): [Anchor, Anchor] {
  const start = { id: from.boxId, rx: from.rx, ry: from.ry };
  if (to.rx !== 0.5 || to.ry !== 0.5) return [start, { id: to.boxId, rx: to.rx, ry: to.ry }];
  const a = content[from.boxId] as BoxRecord;
  const b = content[to.boxId] as BoxRecord;
  const fromPt: Point =
    from.x !== undefined && from.y !== undefined ? { x: from.x, y: from.y } : resolve(start, a);
  const toPt: Point =
    to.x !== undefined && to.y !== undefined
      ? { x: to.x, y: to.y }
      : resolve({ id: to.boxId, rx: to.rx, ry: to.ry }, b);
  const hint = { x: (fromPt.x + toPt.x) / 2, y: (fromPt.y + toPt.y) / 2 };
  return [start, facingAnchors(from.boxId, a, to.boxId, b, hint)[1]];
}

/** Converts a single-axis boxes alignment guide to a CanvasItems SnapGuide segment. */
export function toSnapGuide(guide: Guide): SnapGuide {
  return guide.axis === "x"
    ? { x1: guide.at, y1: -100000, x2: guide.at, y2: 100000 }
    : { x1: -100000, y1: guide.at, x2: 100000, y2: guide.at };
}

/** Converts a CanvasItems SnapGuide segment back to a single-axis boxes Guide. */
export function fromSnapGuide(guide: SnapGuide): Guide {
  return Math.abs(guide.x2 - guide.x1) <= Math.abs(guide.y2 - guide.y1)
    ? { axis: "x", at: guide.x1 }
    : { axis: "y", at: guide.y1 };
}

/** Resolves an AnchorEndpoint into world coordinates. */
export function endpointPoint(endpoint: AnchorEndpoint, content: BoxesContent): Point {
  const box = content[endpoint.boxId];
  if (box?.type === "box")
    return resolve({ id: endpoint.boxId, rx: endpoint.rx, ry: endpoint.ry }, box);
  return { x: endpoint.x ?? 0, y: endpoint.y ?? 0 };
}

export function framesOf(content: BoxesContent): Record<string, CanvasFrame> {
  const frames: Record<string, CanvasFrame> = {};
  for (const [id, area] of areas(content)) {
    frames[id] = { x: area.x, y: area.y, width: area.w, height: area.h };
  }
  return frames;
}

export function applyItemsDraft(
  base: BoxesContent,
  itemsDraft: CanvasItemsDraft | null,
  draw: DrawSession | null,
): BoxesContent {
  if (!itemsDraft) return base;
  if (itemsDraft.kind === "move") {
    const next: BoxesContent = { ...base };
    for (const id of itemsDraft.draft.keys) {
      const record = base[id];
      if (!record || record.type === "connector") continue;
      next[id] = {
        ...record,
        x: Math.round(record.x + itemsDraft.draft.dx),
        y: Math.round(record.y + itemsDraft.draft.dy),
      };
    }
    return next;
  }
  const { key, box } = itemsDraft.draft;
  if (itemsDraft.kind === "draw") {
    if (!draw || draw.id !== key) return base;
    return {
      ...base,
      [key]: {
        ...draw.record,
        x: Math.round(box.x),
        y: Math.round(box.y),
        w: Math.round(box.width),
        h: Math.round(box.height),
      },
    };
  }
  const record = base[key];
  if (!record || record.type === "connector") return base;
  return {
    ...base,
    [key]: {
      ...record,
      x: Math.round(box.x),
      y: Math.round(box.y),
      w: Math.max(GRID, Math.round(box.width)),
      h: Math.max(GRID, Math.round(box.height)),
    },
  };
}

function otherRects(frames: Record<string, CanvasFrame>, exclude: readonly string[]) {
  return Object.entries(frames)
    .filter(([id]) => !exclude.includes(id))
    .map(([, f]) => ({ x: f.x, y: f.y, w: f.width, h: f.height }));
}

export function snapBoxesMove(
  offset: { dx: number; dy: number },
  keys: readonly string[],
  frames: Record<string, CanvasFrame>,
  zoom: number,
) {
  const primary = frames[keys[0]];
  if (!primary) return { dx: offset.dx, dy: offset.dy, guides: [] as SnapGuide[] };
  const start = { x: primary.x, y: primary.y, w: primary.width, h: primary.height };
  const snapped = snapMove(start, offset.dx, offset.dy, otherRects(frames, keys), zoom);
  return {
    dx: snapped.rect.x - start.x,
    dy: snapped.rect.y - start.y,
    guides: snapped.guides.map(toSnapGuide),
  };
}

function handleAxisDelta(
  box: CanvasFrame,
  prev: CanvasFrame,
  handle: ResizeHandle,
  low: string,
  high: string,
  pos: "x" | "y",
  size: "width" | "height",
): number {
  if (handle.includes(low)) return box[pos] - prev[pos];
  if (handle.includes(high)) return box[pos] + box[size] - (prev[pos] + prev[size]);
  return 0;
}

export function snapBoxesResize(
  box: CanvasFrame,
  details: {
    key: string;
    handle: ResizeHandle;
    kind: "resize" | "draw";
    frames: Record<string, CanvasFrame>;
    zoom: number;
  },
  draw: DrawSession | null,
) {
  const others = otherRects(details.frames, [details.key]);
  if (details.kind === "draw") {
    if (!draw || draw.id !== details.key) return { ...box, guides: [] as SnapGuide[] };
    const pointerX = box.x < draw.rawStart.x - 0.001 ? box.x : box.x + box.width;
    const pointerY = box.y < draw.rawStart.y - 0.001 ? box.y : box.y + box.height;
    const snapped = snapDraw(draw.snappedStart, { x: pointerX, y: pointerY }, others, details.zoom);
    return {
      x: snapped.rect.x,
      y: snapped.rect.y,
      width: snapped.rect.w,
      height: snapped.rect.h,
      guides: snapped.guides.map(toSnapGuide),
    };
  }
  const prev = details.frames[details.key];
  if (!prev) return { ...box, guides: [] as SnapGuide[] };
  const dx = handleAxisDelta(box, prev, details.handle, "w", "e", "x", "width");
  const dy = handleAxisDelta(box, prev, details.handle, "n", "s", "y", "height");
  const snapped = snapResize(
    { x: prev.x, y: prev.y, w: prev.width, h: prev.height },
    details.handle,
    dx,
    dy,
    others,
    details.zoom,
  );
  return {
    x: snapped.rect.x,
    y: snapped.rect.y,
    width: snapped.rect.w,
    height: snapped.rect.h,
    guides: snapped.guides.map(toSnapGuide),
  };
}

function patchFields(before: Area, patch: CanvasFramePatch): Record<string, number> {
  const fields: Record<string, number> = {};
  const setIfChanged = (key: "x" | "y" | "w" | "h", next: number | undefined, min?: number) => {
    if (next === undefined) return;
    const rounded = min === undefined ? Math.round(next) : Math.max(min, Math.round(next));
    if (rounded !== before[key]) fields[key] = rounded;
  };
  setIfChanged("x", patch.x);
  setIfChanged("y", patch.y);
  setIfChanged("w", patch.width, GRID);
  setIfChanged("h", patch.height, GRID);
  return fields;
}

export function commitFrameOps(
  content: BoxesContent,
  patches: Record<string, CanvasFramePatch>,
): CanvasOp[] {
  const ops: CanvasOp[] = [];
  for (const [id, patch] of Object.entries(patches)) {
    const before = content[id];
    if (!before || before.type === "connector") continue;
    const fields = patchFields(before, patch);
    if (Object.keys(fields).length) ops.push({ op: "set", id, fields });
  }
  return ops;
}
