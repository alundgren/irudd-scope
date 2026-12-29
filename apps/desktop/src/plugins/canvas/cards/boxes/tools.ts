import { Schema } from "effect";
import type { CardTools } from "../../../../canvas-records/card-types.ts";
import type { CanvasOp, CardContent, RecordValue } from "../../../../canvas-records/contract.ts";
import { byOrder, keyBetween } from "../../../../canvas-records/order.ts";
import {
  BoxAlign,
  BoxTone,
  MAX_TEXT,
  nameOf,
  type Anchor,
  type Area,
  type BoxRecord,
  type BoxesContent,
  type BoxesRecord,
  type ConnectorRecord,
  type SectionRecord,
} from "./contract.ts";
import { GRID, snapGrid } from "./geometry.ts";

const NEW_BOX = { w: 160, h: 80 };
const NEW_SECTION = { w: 360, h: 240 };
/** Space left between a new box and the box it is placed next to. */
const GAP = 3 * GRID;

const Ref = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/));
/** A record ID from read_diagram, or `$name` for a record added earlier in the same call. */
const RecordName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40));
const Kind = Schema.Literals(["box", "database", "queue", "circle", "diamond", "note"]);
const Layer = Schema.Literals(["front", "back"]);
const Side = Schema.Literals(["right", "left", "above", "below"]);
const Text = Schema.String.check(Schema.isMaxLength(MAX_TEXT));
const Coordinate = Schema.Int.check(Schema.isBetween({ minimum: -1_000_000, maximum: 1_000_000 }));
const Size = Schema.Int.check(Schema.isBetween({ minimum: 40, maximum: 4000 }));
const Fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const AnchorPoint = Schema.Struct({ rx: Fraction, ry: Fraction });

const Add = Schema.Struct({
  action: Schema.Literal("add"),
  ref: Schema.optionalKey(Ref),
  text: Text,
  kind: Schema.optionalKey(Kind),
  tone: Schema.optionalKey(BoxTone),
  align: Schema.optionalKey(BoxAlign),
  layer: Schema.optionalKey(Layer),
  near: Schema.optionalKey(RecordName),
  side: Schema.optionalKey(Side),
  x: Schema.optionalKey(Coordinate),
  y: Schema.optionalKey(Coordinate),
  w: Schema.optionalKey(Size),
  h: Schema.optionalKey(Size),
});
const AddSection = Schema.Struct({
  action: Schema.Literal("add_section"),
  ref: Schema.optionalKey(Ref),
  text: Text,
  tone: Schema.optionalKey(BoxTone),
  layer: Schema.optionalKey(Layer),
  title: Schema.optionalKey(Fraction),
  x: Coordinate,
  y: Coordinate,
  w: Schema.optionalKey(Size),
  h: Schema.optionalKey(Size),
});
const Connect = Schema.Struct({
  action: Schema.Literal("connect"),
  ref: Schema.optionalKey(Ref),
  from: RecordName,
  to: RecordName,
  label: Schema.optionalKey(Text),
  tone: Schema.optionalKey(BoxTone),
  dashed: Schema.optionalKey(Schema.Boolean),
  arrowStart: Schema.optionalKey(Schema.Boolean),
  arrowEnd: Schema.optionalKey(Schema.Boolean),
  fromAnchor: Schema.optionalKey(AnchorPoint),
  toAnchor: Schema.optionalKey(AnchorPoint),
});
const Update = Schema.Struct({
  action: Schema.Literal("update"),
  id: RecordName,
  text: Schema.optionalKey(Schema.NullOr(Text)),
  kind: Schema.optionalKey(Kind),
  tone: Schema.optionalKey(Schema.NullOr(BoxTone)),
  align: Schema.optionalKey(Schema.NullOr(BoxAlign)),
  layer: Schema.optionalKey(Layer),
  title: Schema.optionalKey(Schema.NullOr(Fraction)),
  label: Schema.optionalKey(Schema.NullOr(Text)),
  dashed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  arrowStart: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  arrowEnd: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  fromAnchor: Schema.optionalKey(AnchorPoint),
  toAnchor: Schema.optionalKey(AnchorPoint),
  x: Schema.optionalKey(Coordinate),
  y: Schema.optionalKey(Coordinate),
  w: Schema.optionalKey(Size),
  h: Schema.optionalKey(Size),
});
const Remove = Schema.Struct({ action: Schema.Literal("remove"), id: RecordName });
const Change = Schema.Union([Add, AddSection, Connect, Update, Remove]);
const Changes = Schema.Array(Change).check(Schema.isMinLength(1), Schema.isMaxLength(50));
type Change = typeof Change.Type;

const decodeChanges = Schema.decodeUnknownSync(Changes, { onExcessProperty: "error" });

class ToolError extends Error {}

type Rect = { x: number; y: number; w: number; h: number };
const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const STEP = {
  right: { x: 1, y: 0, word: "further right" },
  left: { x: -1, y: 0, word: "further left" },
  below: { x: 0, y: 1, word: "lower" },
  above: { x: 0, y: -1, word: "higher" },
} as const;

/** The connector ends that join two boxes along their facing sides at offset `slot` (0..1). */
function facingAnchors(
  from: string,
  a: BoxRecord,
  to: string,
  b: BoxRecord,
  slot = 0.5,
): [Anchor, Anchor] {
  const dx = b.x + b.w / 2 - (a.x + a.w / 2);
  const dy = b.y + b.h / 2 - (a.y + a.h / 2);
  if (Math.abs(dx) >= Math.abs(dy))
    return dx >= 0
      ? [
          { id: from, rx: 1, ry: slot },
          { id: to, rx: 0, ry: slot },
        ]
      : [
          { id: from, rx: 0, ry: slot },
          { id: to, rx: 1, ry: slot },
        ];
  return dy >= 0
    ? [
        { id: from, rx: slot, ry: 1 },
        { id: to, rx: slot, ry: 0 },
      ]
    : [
        { id: from, rx: slot, ry: 0 },
        { id: to, rx: slot, ry: 1 },
      ];
}

/** Evenly spaced positions along a box edge for `count` parallel connectors. */
function parallelSlots(count: number): number[] {
  if (count <= 1) return [0.5];
  if (count === 2) return [0.3, 0.7];
  return Array.from(
    { length: count },
    (_, index) => Math.round((0.2 + (0.6 * index) / (count - 1)) * 100) / 100,
  );
}

/** Where a connector's ends sit along the facing sides of its boxes, or null on other sides. */
function facingSlots({ from, to }: ConnectorRecord, a: BoxRecord, b: BoxRecord) {
  const [defaultFrom, defaultTo] = facingAnchors(from.id, a, to.id, b);
  const [side, along] = defaultFrom.ry === 0.5 ? (["rx", "ry"] as const) : (["ry", "rx"] as const);
  if (from[side] !== defaultFrom[side] || to[side] !== defaultTo[side]) return null;
  return [from[along], to[along]];
}

/** The middle of the widest free stretch along a box edge. */
function freeSlot(taken: readonly number[]): number {
  const marks = [0, ...taken, 1].toSorted((a, b) => a - b);
  let slot = 0.5;
  let widest = 0;
  for (let index = 1; index < marks.length; index++) {
    const gap = marks[index]! - marks[index - 1]!;
    // Sums of decimals differ by rounding, which must not decide between equal stretches.
    if (gap > widest + 0.001) {
      widest = gap;
      slot = marks[index - 1]! + gap / 2;
    }
  }
  return Math.round(slot * 100) / 100;
}

/**
 * Turns an agent's list of changes into ops against the card. Later changes see earlier ones,
 * so `$name` refers to a record added earlier in the same list.
 */
export function planBoxesEdit(content: CardContent, input: unknown) {
  let changes: readonly Change[];
  try {
    changes = decodeChanges(input);
  } catch (error) {
    throw new ToolError(
      `The changes are not valid: ${error instanceof Error ? error.message.slice(0, 600) : ""}`,
    );
  }
  const work: BoxesContent = { ...(content as BoxesContent) };
  const ops: CanvasOp[] = [];
  const warnings: string[] = [];
  const summary: string[] = [];
  const sortedZ = Object.values(work)
    .map((record) => record.z)
    .toSorted(byOrder);
  let top = sortedZ.at(-1);
  let bottom = sortedZ[0];
  const nextZ = (layer?: "front" | "back") => {
    if (layer === "back") {
      bottom = keyBetween(undefined, bottom);
      top ??= bottom;
      return bottom;
    }
    top = keyBetween(top, undefined);
    bottom ??= top;
    return top;
  };
  let unnamed = 0;
  const newName = (ref: string | undefined) => {
    const id = `$${ref ?? `_${++unnamed}`}`;
    if (work[id]) throw new ToolError(`${id} is added twice.`);
    return id;
  };
  const find = (name: string): [string, BoxesRecord] => {
    const record = work[name];
    if (!record)
      throw new ToolError(
        name.startsWith("$")
          ? `${name} must be added earlier in the same changes.`
          : `There is no record ${name}. Read the diagram again.`,
      );
    return [name, record];
  };
  const area = (name: string): Area => {
    const [, record] = find(name);
    if (record.type === "connector") throw new ToolError(`${name} is a connector, not a box.`);
    return record;
  };
  const box = (name: string): BoxRecord => {
    const record = area(name);
    if (record.type !== "box") throw new ToolError(`${name} is a section, not a box.`);
    return record;
  };
  const blockers = (rect: Rect, except?: string) =>
    Object.entries(work).filter(
      ([id, record]) => id !== except && record.type === "box" && overlaps(rect, record),
    );

  /** Moves a new box along `side` in grid steps until it covers no other box. */
  const clear = (rect: Rect, side: keyof typeof STEP, name: string) => {
    const step = STEP[side];
    const start = { x: rect.x, y: rect.y };
    let covered: string[] = [];
    for (let tries = 0; tries < 500; tries++) {
      const hit = blockers(rect);
      if (!hit.length) break;
      if (!covered.length) covered = hit.map(([, record]) => nameOf(record as Area));
      rect.x += step.x * GRID;
      rect.y += step.y * GRID;
    }
    const moved = Math.abs(rect.x - start.x) + Math.abs(rect.y - start.y);
    if (moved)
      warnings.push(
        `Placed ${name} ${moved} ${step.word} than asked so it does not cover ${covered.join(", ")}.`,
      );
  };

  for (const change of changes) {
    if (change.action === "add") {
      const id = newName(change.ref);
      const w = snapGrid(change.w ?? NEW_BOX.w) || GRID;
      const h = snapGrid(change.h ?? NEW_BOX.h) || GRID;
      const rect: Rect = { x: 0, y: 0, w, h };
      const name = nameOf({ type: "box", kind: change.kind, text: change.text });
      if (change.x !== undefined || change.y !== undefined) {
        rect.x = snapGrid(change.x ?? 0);
        rect.y = snapGrid(change.y ?? 0);
        const hit = blockers(rect);
        if (hit.length && !change.layer)
          warnings.push(
            `${name} covers ${hit.map(([, record]) => nameOf(record as Area)).join(", ")}.`,
          );
      } else if (change.near) {
        const near = area(change.near);
        const side = change.side ?? "right";
        rect.x =
          side === "right"
            ? near.x + near.w + GAP
            : side === "left"
              ? near.x - GAP - w
              : near.x + (near.w - w) / 2;
        rect.y =
          side === "below"
            ? near.y + near.h + GAP
            : side === "above"
              ? near.y - GAP - h
              : near.y + (near.h - h) / 2;
        rect.x = snapGrid(rect.x);
        rect.y = snapGrid(rect.y);
        clear(rect, side, name);
      } else {
        const all = Object.values(work).filter((record) => record.type !== "connector") as Area[];
        if (all.length) {
          rect.x = snapGrid(Math.max(...all.map((record) => record.x + record.w)) + GAP);
          rect.y = snapGrid(Math.min(...all.map((record) => record.y)));
        }
        clear(rect, "right", name);
      }
      const value: BoxRecord = {
        type: "box",
        ...(change.kind && change.kind !== "box" ? { kind: change.kind } : {}),
        ...(change.tone ? { tone: change.tone } : {}),
        ...(change.align && change.align !== "center" ? { align: change.align } : {}),
        ...rect,
        ...(change.text ? { text: change.text } : {}),
        z: nextZ(change.layer),
      };
      work[id] = value;
      ops.push({ op: "put", id, value });
      summary.push(`Added ${name}`);
    } else if (change.action === "add_section") {
      const id = newName(change.ref);
      const w = snapGrid(change.w ?? NEW_SECTION.w) || GRID;
      const h = snapGrid(change.h ?? NEW_SECTION.h) || GRID;
      const rect: Rect = { x: snapGrid(change.x), y: snapGrid(change.y), w, h };
      const value: SectionRecord = {
        type: "section",
        ...(change.tone ? { tone: change.tone } : {}),
        ...rect,
        ...(change.text ? { text: change.text } : {}),
        ...(change.title !== undefined ? { title: change.title } : {}),
        z: nextZ(change.layer),
      };
      work[id] = value;
      ops.push({ op: "put", id, value });
      summary.push(`Added section ${nameOf(value)}`);
    } else if (change.action === "connect") {
      const id = newName(change.ref);
      const fromBox = box(change.from);
      const toBox = box(change.to);
      if (change.from === change.to) throw new ToolError("A connector needs two different boxes.");

      let from: Anchor;
      let to: Anchor;
      if (change.fromAnchor || change.toAnchor) {
        const [defaultFrom, defaultTo] = facingAnchors(change.from, fromBox, change.to, toBox);
        from = change.fromAnchor
          ? { id: change.from, rx: change.fromAnchor.rx, ry: change.fromAnchor.ry }
          : defaultFrom;
        to = change.toAnchor
          ? { id: change.to, rx: change.toAnchor.rx, ry: change.toAnchor.ry }
          : defaultTo;
      } else {
        const taken: number[] = [];
        const siblings: [string, ConnectorRecord][] = [];
        for (const [siblingId, record] of Object.entries(work)) {
          if (record.type !== "connector") continue;
          const forward = record.from.id === change.from && record.to.id === change.to;
          const backward = record.from.id === change.to && record.to.id === change.from;
          if (!forward && !backward) continue;
          const ends = forward
            ? facingSlots(record, fromBox, toBox)
            : facingSlots(record, toBox, fromBox);
          if (!ends) continue;
          taken.push(...ends);
          siblings.push([siblingId, record]);
        }
        // Only connectors still on the default midpoint move. Any other place was chosen.
        const slots = taken.every((slot) => slot === 0.5)
          ? parallelSlots(siblings.length + 1)
          : [freeSlot(taken)];
        if (slots.length === 1) siblings.length = 0;
        siblings.forEach(([siblingId, sibling], index) => {
          const slot = slots[index]!;
          const sFromBox = work[sibling.from.id] as BoxRecord;
          const sToBox = work[sibling.to.id] as BoxRecord;
          const [nextFrom, nextTo] = facingAnchors(
            sibling.from.id,
            sFromBox,
            sibling.to.id,
            sToBox,
            slot,
          );
          work[siblingId] = { ...sibling, from: nextFrom, to: nextTo };
          ops.push({ op: "set", id: siblingId, fields: { from: nextFrom, to: nextTo } });
        });
        [from, to] = facingAnchors(change.from, fromBox, change.to, toBox, slots.at(-1)!);
      }

      const value: ConnectorRecord = {
        type: "connector",
        from,
        to,
        ...(change.label ? { label: change.label } : {}),
        ...(change.tone ? { tone: change.tone } : {}),
        ...(change.dashed ? { dashed: true } : {}),
        ...(change.arrowStart ? { arrowStart: true } : {}),
        ...(change.arrowEnd === false ? { arrowEnd: false } : {}),
        z: nextZ(),
      };
      work[id] = value;
      ops.push({ op: "put", id, value });
      summary.push(`Connected ${nameOf(fromBox)} to ${nameOf(toBox)}`);
    } else if (change.action === "update") {
      const [id, record] = find(change.id);
      const fields: Record<string, unknown> = {};
      if (record.type === "connector") {
        for (const key of ["text", "kind", "align", "title", "x", "y", "w", "h"] as const)
          if (change[key] !== undefined)
            throw new ToolError(`${id} is a connector; cannot change ${key}.`);
        if (change.label !== undefined) fields.label = change.label || null;
        if (change.tone !== undefined) fields.tone = change.tone;
        if (change.dashed !== undefined) fields.dashed = change.dashed ? true : null;
        if (change.arrowStart !== undefined) fields.arrowStart = change.arrowStart ? true : null;
        if (change.arrowEnd !== undefined)
          fields.arrowEnd = change.arrowEnd === false ? false : null;
        if (change.fromAnchor !== undefined)
          fields.from = { id: record.from.id, rx: change.fromAnchor.rx, ry: change.fromAnchor.ry };
        if (change.toAnchor !== undefined)
          fields.to = { id: record.to.id, rx: change.toAnchor.rx, ry: change.toAnchor.ry };
        if (change.layer !== undefined) fields.z = nextZ(change.layer);
      } else {
        for (const key of [
          "label",
          "dashed",
          "arrowStart",
          "arrowEnd",
          "fromAnchor",
          "toAnchor",
        ] as const)
          if (change[key] !== undefined)
            throw new ToolError(`${id} is not a connector; cannot change ${key}.`);
        if (change.text !== undefined) fields.text = change.text || null;
        if (change.tone !== undefined) fields.tone = change.tone;
        if (change.layer !== undefined) fields.z = nextZ(change.layer);
        if (change.kind !== undefined) {
          if (record.type !== "box") throw new ToolError(`${id} is a section; it has no kind.`);
          fields.kind = change.kind === "box" ? null : change.kind;
        }
        if (change.align !== undefined) {
          if (record.type !== "box") throw new ToolError(`${id} is a section; it has no align.`);
          fields.align = change.align === "center" ? null : change.align;
        }
        if (change.title !== undefined) {
          if (record.type !== "section")
            throw new ToolError(`${id} is a box; only sections have a title position.`);
          fields.title = change.title;
        }
        for (const key of ["x", "y"] as const)
          if (change[key] !== undefined) fields[key] = snapGrid(change[key]);
        for (const key of ["w", "h"] as const)
          if (change[key] !== undefined) fields[key] = snapGrid(change[key]) || GRID;
      }
      if (!Object.keys(fields).length) throw new ToolError(`The change to ${id} changes nothing.`);
      const next = { ...record } as Record<string, unknown>;
      for (const [field, value] of Object.entries(fields))
        if (value === null) delete next[field];
        else next[field] = value;
      work[id] = next as BoxesRecord;
      ops.push({ op: "set", id, fields: fields as RecordValue });
      summary.push(
        `Changed ${record.type === "connector" ? `connector ${record.label ?? id}` : nameOf(record)}`,
      );
    } else {
      const [id, record] = find(change.id);
      ops.push({ op: "del", id });
      delete work[id];
      let linked = 0;
      if (record.type === "box")
        for (const [other, item] of Object.entries(work))
          if (item.type === "connector" && (item.from.id === id || item.to.id === id)) {
            ops.push({ op: "del", id: other });
            delete work[other];
            linked++;
          }
      summary.push(
        `Removed ${record.type === "connector" ? "a connector" : nameOf(record)}${linked ? ` and ${linked} connector${linked === 1 ? "" : "s"}` : ""}`,
      );
    }
  }
  return { ops, warnings, summary };
}

/** What read_diagram returns: every record with the fields an agent needs to change it. */
export function describeBoxes(content: CardContent) {
  const records = Object.entries(content as BoxesContent);
  return {
    boxes: records.flatMap(([id, record]) =>
      record.type === "box"
        ? [
            {
              id,
              kind: record.kind ?? "box",
              ...(record.tone ? { tone: record.tone } : {}),
              ...(record.align ? { align: record.align } : {}),
              text: record.text ?? "",
              x: record.x,
              y: record.y,
              w: record.w,
              h: record.h,
            },
          ]
        : [],
    ),
    sections: records.flatMap(([id, record]) =>
      record.type === "section"
        ? [
            {
              id,
              ...(record.tone ? { tone: record.tone } : {}),
              text: record.text ?? "",
              ...(record.title !== undefined ? { title: record.title } : {}),
              x: record.x,
              y: record.y,
              w: record.w,
              h: record.h,
            },
          ]
        : [],
    ),
    connectors: records.flatMap(([id, record]) =>
      record.type === "connector"
        ? [
            {
              id,
              from: record.from.id,
              to: record.to.id,
              fromAnchor: { rx: record.from.rx, ry: record.from.ry },
              toAnchor: { rx: record.to.rx, ry: record.to.ry },
              label: record.label ?? "",
              ...(record.tone ? { tone: record.tone } : {}),
              ...(record.dashed ? { dashed: true } : {}),
              ...(record.arrowStart ? { arrowStart: true } : {}),
              ...(record.arrowEnd === false ? { arrowEnd: false } : {}),
            },
          ]
        : [],
    ),
  };
}

export const boxesTools: CardTools = {
  describe: describeBoxes,
  plan: (content, input) => {
    try {
      return planBoxesEdit(content, input);
    } catch (error) {
      if (error instanceof ToolError) return { error: error.message };
      throw error;
    }
  },
  read: {
    name: "read_diagram",
    label: "Read card",
    description: [
      "Read the open card: a boxes-and-arrows diagram. Returns its version, its boxes (id, kind, tone?, text, x, y, w, h), sections (dashed areas with a title, tone?, title position) and connectors (arrows between boxes with anchors, label, tone?, dashed?, arrowStart?, arrowEnd?). Coordinates are in diagram units on a 20-unit grid; y grows downward.",
      "It also returns a PNG picture of the whole diagram, drawn the way the person's editor draws it. Look at it for text that overflows or is cut off, labels that sit on borders or other text, and lines drawn over each other. `picture` says how the picture maps to the diagram: pixel (px, py) shows the point (left + px / scale, top + py / scale).",
      "After edit_diagram, read again and look at the new picture to check the result.",
    ].join("\n"),
  },
  edit: {
    name: "edit_diagram",
    label: "Change card",
    description: [
      "Change the open card. Each call is saved at once and shows in the person's editor; the person can undo your whole turn.",
      "`changes` is a list applied in order:",
      '- {"action":"add","text":"Redis\\nSession TTL","kind":"database","tone":"teal","align":"top","near":"<id>","side":"below","ref":"cache"} adds a box. kind is box, database, queue, circle, diamond, or note (borderless caption). Multi-line box text styles line 1 as a bold title and remaining lines as quieter detail. Optional tone uses Scope\'s oxide set: teal, blue, brass, rust, or chalk. Optional align ("top"|"center") keeps text at the top when nesting inner boxes. Optional layer ("front"|"back") controls z-order. Place next to an existing box with near and side (right, left, above or below), or give x and y. w and h are optional.',
      '- {"action":"add_section","text":"T3 CODE","x":0,"y":0,"w":420,"h":240,"title":0.1,"tone":"blue","ref":"t3"} adds a dashed grouping section. Optional title (0..1) places the heading along the top edge.',
      '- {"action":"connect","from":"<id>","to":"$cache","label":"reads","tone":"brass","dashed":false,"arrowStart":false,"arrowEnd":true,"fromAnchor":{"rx":1,"ry":0.3},"toAnchor":{"rx":0,"ry":0.3}} adds an arrow between two boxes. When fromAnchor/toAnchor are omitted, multiple connectors between the same two boxes automatically spread apart so bidirectional arrows do not collide.',
      '- {"action":"update","id":"<id>",...} changes text, kind, tone (null clears), layer, title (sections), x, y, w, h, or connector label, tone, dashed, arrowStart, arrowEnd, fromAnchor, toAnchor.',
      '- {"action":"remove","id":"<id>"} removes a record; removing a box removes its connectors.',
      "Use ids from read_diagram. A ref names a record you add, so later changes in the same call can use it as $ref; the result maps each ref to its new id.",
      "Pass `version` from your last read_diagram. If the person changed the same things since, the call is refused with the current value and nothing changes; read again and decide.",
      "Pass a new `requestId` with each call. Sending the same requestId with the same changes again returns the first result without changing anything twice.",
    ].join("\n"),
  },
};
