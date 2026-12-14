import { expect, test } from "vite-plus/test";
import type { CardContent } from "../../apps/desktop/src/canvas-records/contract.ts";
import { applyOps } from "../../apps/desktop/src/canvas-records/changes.ts";
import {
  blockOps,
  MAX_IMAGE_WIDTH,
  MIN_IMAGE_WIDTH,
  normalizeInlines,
  pageBlocks,
  sameBlocks,
  steppedImageWidth,
  type Block,
  type StoredBlock,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import {
  descendantsOf,
  notebookCard,
  type PageRecord,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/contract.ts";
import {
  applyInputRule,
  backspaceAtLineStart,
  deleteAtLineEnd,
  deleteRange,
  insertImage,
  insertLines,
  insertPageLink,
  insertText,
  removeLine,
  setImageCaption,
  setImageLayout,
  setLineKind,
  setLink,
  sliceLines,
  splitLine,
  toggleMark,
  type BlockTargetKind,
  type Edit,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/commands.ts";
import {
  assignIds,
  atomSel,
  caret,
  clampSel,
  isAtom,
  isCollapsed,
  isRich,
  isText,
  lineChars,
  lineLength,
  selectedAtom,
  type Line,
  type Pos,
  type Sel,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/lines.ts";
import { flattenedTree } from "../../apps/desktop/src/plugins/canvas/cards/notebook/layout.ts";
import { pageAfterDelete } from "../../apps/desktop/src/plugins/canvas/cards/notebook/page-view.tsx";
import { notebookTools } from "../../apps/desktop/src/plugins/canvas/cards/notebook/tools.ts";
import { keysBetween } from "../../apps/desktop/src/canvas-records/order.ts";

/**
 * These tests make up pages and edits from a seed and check rules that must hold for all of
 * them. A failure names its seed. SCOPE_PROPERTY_RUNS=20000 tries many more pages.
 */
const RUNS = Number(process.env.SCOPE_PROPERTY_RUNS) || 300;
const STEPS = 40;

/** Numbers that look random and are the same for the same seed. */
function seeded(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  return { next, int, pick, chance: (p: number) => next() < p };
}
type Random = ReturnType<typeof seeded>;

const PAGE = "page0001";
const IMAGES = ["img00001", "img00002"];
const PAGES = [PAGE, "page0002"];
const HREFS = ["https://example.com/a", "mailto:someone@example.com"];
const TARGETS: BlockTargetKind[] = [
  "paragraph",
  "h1",
  "h2",
  "h3",
  "bulletList",
  "orderedList",
  "blockquote",
  "codeBlock",
  "divider",
];
// Letters, the characters Markdown shortcuts use, an accent made of two code points, emoji
// made of two and of eight code units, and line breaks.
const PIECES = [
  "a",
  "b",
  "Word",
  " ",
  "#",
  "-",
  "1.",
  ">",
  "```",
  "---",
  "é",
  "👍",
  "👨‍👩‍👧",
  "漢",
  "\n",
  "\r\n",
  "\t",
];

function someText(random: Random, max = 4): string {
  let out = "";
  for (let i = random.int(max + 1); i > 0; i--) out += random.pick(PIECES);
  return out;
}

function someLine(random: Random): Line {
  const kind = random.int(10);
  if (kind === 0) return { kind: "divider" };
  if (kind === 1) {
    const image: Line = { kind: "image", imageId: random.pick(IMAGES), caption: "" };
    return random.chance(0.5) ? { ...image, width: 20 + random.int(81), float: "left" } : image;
  }
  if (kind === 2) return { kind: "code", lang: random.pick(["", "ts"]), text: someText(random) };
  const text = someText(random).replace(/[\r\n]/g, "");
  const marks = random.chance(0.3) ? { bold: true as const } : {};
  const inlines = normalizeInlines([
    ...(text ? [{ type: "text" as const, text, ...marks }] : []),
    ...(random.chance(0.2) ? [{ type: "pageLink" as const, pageId: random.pick(PAGES) }] : []),
    ...(random.chance(0.3) ? [{ type: "text" as const, text: "tail" }] : []),
  ]);
  return {
    kind: random.pick(["paragraph", "paragraph", "h1", "h2", "quote", "bullet", "ordered"]),
    inlines,
  };
}

/** A caret place the browser could report: never between the two halves of one character. */
function somePos(random: Random, lines: readonly Line[]): Pos {
  const line = random.int(lines.length);
  const target = lines[line]!;
  if (isAtom(target)) return { line, offset: random.int(2) };
  const chars = lineChars(target);
  let offset = random.int(chars.length + 1);
  while (offset > 0 && offset < chars.length && LOW_HALF.test(chars[offset]!)) offset--;
  return { line, offset };
}

const HIGH_HALF = /[\uD800-\uDBFF]/;
const LOW_HALF = /[\uDC00-\uDFFF]/;

/** How many code units Backspace takes away before this place: two for an emoji half pair. */
function charBefore(line: Line, offset: number): number {
  return isText(line) && LOW_HALF.test(lineChars(line)[offset - 1] ?? "") ? 2 : 1;
}

function charAfter(line: Line, offset: number): number {
  return isText(line) && HIGH_HALF.test(lineChars(line)[offset] ?? "") ? 2 : 1;
}

function someSel(random: Random, lines: readonly Line[]): Sel {
  const focus = somePos(random, lines);
  if (random.chance(0.6)) return caret(focus);
  if (random.chance(0.15)) {
    const atom = lines.findIndex(isAtom);
    if (atom >= 0) return atomSel(atom);
  }
  return { anchor: somePos(random, lines), focus };
}

/** One edit a person could make, the way the editor asks the commands for it. */
function someEdit(random: Random, lines: Line[], sel: Sel): Edit {
  const pos = sel.focus;
  const line = lines[pos.line]!;
  const collapsed = isCollapsed(sel);
  switch (random.int(14)) {
    case 0:
    case 1:
      return insertText(lines, sel, someText(random) || "x");
    case 2:
      return splitLine(lines, sel);
    case 3:
      if (!collapsed) return deleteRange(lines, sel.anchor, sel.focus);
      if (isAtom(line) && pos.offset === 1) return { lines, sel: atomSel(pos.line) };
      if (pos.offset === 0) return backspaceAtLineStart(lines, pos);
      return deleteRange(lines, { ...pos, offset: pos.offset - charBefore(line, pos.offset) }, pos);
    case 4:
      if (!collapsed) return deleteRange(lines, sel.anchor, sel.focus);
      if (isAtom(line) && pos.offset === 0) return { lines, sel: atomSel(pos.line) };
      if (pos.offset === lineLength(line)) return deleteAtLineEnd(lines, pos);
      return deleteRange(lines, pos, { ...pos, offset: pos.offset + charAfter(line, pos.offset) });
    case 5:
      return toggleMark(lines, sel, random.pick(["bold", "italic"]));
    case 6:
      return setLink(lines, sel, random.chance(0.7) ? random.pick(HREFS) : null);
    case 7:
      return setLineKind(lines, sel, random.pick(TARGETS));
    case 8:
      return (collapsed && applyInputRule(lines, pos)) || { lines, sel };
    case 9: {
      const pasted = Array.from({ length: 1 + random.int(3) }, () => someLine(random));
      return insertLines(lines, sel, pasted);
    }
    case 10:
      return insertPageLink(lines, pos, random.pick(PAGES));
    case 11:
      return insertImage(lines, pos, random.pick(IMAGES));
    case 12: {
      const atom = selectedAtom(lines, sel);
      return atom === null ? { lines, sel } : removeLine(lines, atom);
    }
    default: {
      const image = lines.findIndex((item) => item.kind === "image");
      if (image < 0) return { lines, sel };
      const next = random.chance(0.5)
        ? setImageCaption(lines, image, someText(random).replace(/[\r\n]/g, ""))
        : setImageLayout(lines, image, {
            width: random.pick([null, 5, 20, 55.5, 100, 400]),
            float: random.pick([null, "left", "right"] as const),
          });
      return { lines: next, sel: clampSel(next, sel) };
    }
  }
}

const LONE_HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function startContent(): CardContent {
  const page: PageRecord = { type: "page", order: "V", title: "Page" };
  const image = { type: "image", blobId: "a".repeat(64), mime: "image/png", w: 4, h: 4 };
  return {
    [PAGE]: page,
    page0002: { ...page, order: "k" },
    img00001: image,
    img00002: image,
  };
}

test("any run of edits leaves a page the editor can show and Scope can save", () => {
  for (let seed = 1; seed <= RUNS; seed++) {
    const random = seeded(seed);
    let made = 0;
    const newId = () => `b${String(++made).padStart(7, "0")}`;
    let content = startContent();
    let saved: StoredBlock[] = [];
    let lines: Line[] = assignIds(
      Array.from({ length: 1 + random.int(4) }, () => someLine(random)),
      newId,
    );
    const trail: string[] = [];
    const where = () => `seed ${seed}, after ${trail.length} edits`;

    for (let step = 0; step < STEPS; step++) {
      const sel = someSel(random, lines);
      const edit = someEdit(random, lines, sel);
      trail.push(JSON.stringify(sel));
      const blocks: Block[] = assignIds(edit.lines, newId);
      lines = blocks;

      // The editor can show it: there is a line, the selection is inside the page, and no
      // two lines share an ID.
      expect(lines.length, where()).toBeGreaterThan(0);
      expect(clampSel(lines, edit.sel), where()).toEqual(edit.sel);
      expect(new Set(blocks.map((block) => block.id)).size, where()).toBe(blocks.length);
      for (const line of lines) {
        if (isRich(line)) expect(normalizeInlines(line.inlines), where()).toEqual(line.inlines);
        if (isText(line)) expect(LONE_HALF.test(lineChars(line)), where()).toBe(false);
      }

      // Scope can save it: every record passes the contract, and reading the page back
      // gives the same blocks.
      const next = blockOps(PAGE, saved, blocks);
      const after = applyOps(content, next.ops).content;
      for (const op of next.ops)
        if (op.op !== "del")
          expect(() => notebookCard.validate(after[op.id]!), where()).not.toThrow();
      expect(notebookCard.check(after), where()).toEqual([]);
      const stored = pageBlocks(after, PAGE);
      expect(sameBlocks(stored, next.blocks), where()).toBe(true);
      expect(
        sameBlocks(
          stored.map(({ order: _order, ...block }) => block),
          blocks,
        ),
        where(),
      ).toBe(true);
      const orders = stored.map((block) => block.order);
      expect(new Set(orders).size, where()).toBe(orders.length);
      content = after;
      saved = next.blocks;
    }
  }
});

test("deleting a selection gives the same page from either end, and cut text pastes back", () => {
  for (let seed = 1; seed <= RUNS; seed++) {
    const random = seeded(seed);
    const lines: Line[] = Array.from({ length: 1 + random.int(5) }, () => someLine(random));
    const a = somePos(random, lines);
    const b = somePos(random, lines);
    const forward = deleteRange(lines, a, b);
    expect(deleteRange(lines, b, a), `seed ${seed}`).toEqual(forward);

    // Text cut from inside one line goes back where it was.
    const line = lines[a.line]!;
    if (!isRich(line)) continue;
    const end = somePos(random, [line]);
    const sel = { anchor: a, focus: { line: a.line, offset: end.offset } };
    const cut = deleteRange(lines, sel.anchor, sel.focus);
    const back = insertLines(cut.lines, cut.sel, sliceLines(lines, sel));
    expect(lineChars(back.lines[a.line] as typeof line), `seed ${seed}`).toBe(lineChars(line));
    expect(back.lines.length, `seed ${seed}`).toBe(lines.length);
  }
});

test("a step narrower never widens a picture, a step wider never narrows it, and both stay in range", () => {
  for (let seed = 1; seed <= RUNS * 4; seed++) {
    const from = seeded(seed).next() * 130;
    const smaller = steppedImageWidth(from, -1);
    const larger = steppedImageWidth(from, 1);
    if (smaller !== null) expect(smaller, `from ${from}`).toBeLessThan(from);
    if (larger !== null) expect(larger, `from ${from}`).toBeGreaterThan(from);
    for (const width of [smaller, larger]) {
      if (width === null) continue;
      expect(width).toBeGreaterThanOrEqual(MIN_IMAGE_WIDTH);
      expect(width).toBeLessThanOrEqual(MAX_IMAGE_WIDTH);
      expect(Number.isInteger(width)).toBe(true);
    }
    // A picture inside the range can always be stepped one way or the other.
    if (from >= MIN_IMAGE_WIDTH && from <= MAX_IMAGE_WIDTH)
      expect(smaller ?? larger, `from ${from}`).not.toBeNull();
  }
});

function someTree(random: Random): CardContent {
  const content: CardContent = {};
  const ids: string[] = [];
  const count = 1 + random.int(9);
  const orders = keysBetween(undefined, undefined, count);
  for (let i = 0; i < count; i++) {
    const id = `page${String(i).padStart(4, "0")}`;
    const parentId = ids.length && random.chance(0.6) ? random.pick(ids) : undefined;
    content[id] = {
      type: "page",
      order: random.pick(orders),
      title: id,
      ...(parentId === undefined ? {} : { parentId }),
    };
    ids.push(id);
  }
  return content;
}

test("deleting a page opens its parent, or a top-level page that is still there", () => {
  for (let seed = 1; seed <= RUNS * 2; seed++) {
    const random = seeded(seed);
    const content = someTree(random);
    const ids = Object.keys(content);
    const target = random.pick(ids);
    const gone = new Set([target, ...descendantsOf(content, target)]);
    const next = pageAfterDelete(content, target);
    const label = `seed ${seed}, deleting ${target}`;
    if (gone.size === ids.length) {
      expect(next, label).toBeNull();
      continue;
    }
    expect(next, label).not.toBeNull();
    expect(gone.has(next!), label).toBe(false);
    const parentId = (content[target] as PageRecord).parentId;
    if (parentId !== undefined) expect(next, label).toBe(parentId);
    else
      expect(
        flattenedTree(content)
          .filter((row) => row.depth === 0)
          .map((row) => row.id),
        label,
      ).toContain(next);
  }
});

const TEXT_FIELDS = ["text", "inlines"];
const CODE_FIELDS = ["text", "lang"];
const IMAGE_FIELDS = ["imageId", "caption", "width", "float"];

test("blocks an agent writes are refused or saved as valid records, never saved broken", () => {
  const numbers = [Number.NaN, -1, 0, 19.99, 20, 20.4, 55, 99.6, 100, 100.01, 150, 1e9];
  let saved = 0;
  let refused = 0;
  for (let seed = 1; seed <= RUNS * 2; seed++) {
    const random = seeded(seed);
    const content = startContent();
    const kind = random.pick([
      "paragraph",
      "h1",
      "quote",
      "bullet",
      "ordered",
      "code",
      "divider",
      "image",
      "image",
    ]);
    const block: Record<string, unknown> = { kind };
    // A field the kind uses is nearly always there, and one it does not use only now and then.
    const used = kind === "image" ? IMAGE_FIELDS : kind === "code" ? CODE_FIELDS : TEXT_FIELDS;
    const has = (field: string) => random.chance(used.includes(field) ? 0.8 : 0.1);
    if (has("text")) block.text = someText(random, 6);
    if (has("inlines"))
      block.inlines = Array.from({ length: random.int(4) }, () =>
        random.chance(0.2)
          ? { type: "pageLink", pageId: random.pick([...PAGES, "nopage01"]) }
          : {
              type: "text",
              text: someText(random),
              ...(random.chance(0.3) ? { bold: random.chance(0.5) } : {}),
              ...(random.chance(0.3)
                ? { href: random.pick([...HREFS, "javascript:alert(1)", ""]) }
                : {}),
            },
      );
    if (has("lang")) block.lang = random.pick(["", "ts", "ts", "c++", "two words", "x".repeat(40)]);
    if (has("imageId")) block.imageId = random.pick([...IMAGES, ...IMAGES, "noimg001", PAGE]);
    if (has("caption")) block.caption = someText(random);
    if (has("width")) block.width = random.pick(numbers);
    if (has("float")) block.float = random.pick(["left", "right"]);
    const input = [{ action: "update_page", id: PAGE, blocks: [block] }];

    const plan = notebookTools.plan(content, input);
    if ("error" in plan) {
      // A refusal tells the agent what was wrong; a crash inside the planner would not.
      expect(plan.error, `seed ${seed}: ${JSON.stringify(block)}`).not.toMatch(
        /undefined|is not a function|Cannot read|Could not plan/,
      );
      refused++;
      continue;
    }
    const after = applyOps(content, plan.ops).content;
    expect(notebookCard.check(after), `seed ${seed}: ${JSON.stringify(block)}`).toEqual([]);
    for (const op of plan.ops) {
      if (op.op !== "put") continue;
      expect(
        () => notebookCard.validate(op.value),
        `seed ${seed}: ${JSON.stringify(block)}`,
      ).not.toThrow();
      // A picture on a page is one the notebook holds.
      if (op.value.kind === "image")
        expect(after[op.value.imageId as string]?.type, `seed ${seed}`).toBe("image");
    }
    saved++;
  }
  // Both answers must happen often, or the rule above was checked against nothing.
  expect(saved).toBeGreaterThan(RUNS / 4);
  expect(refused).toBeGreaterThan(RUNS / 4);
});
