import { act, fireEvent, render, screen } from "@testing-library/react";
import { useCallback } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { ScopeBridge } from "../../apps/desktop/src/bridge.ts";
import { useIdPool } from "../../apps/desktop/src/plugins/canvas/card-editor.tsx";
import {
  inlinePlainText,
  pageBlocks,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import type { PageRecord } from "../../apps/desktop/src/plugins/canvas/cards/notebook/contract.ts";
import { NotebookPageView } from "../../apps/desktop/src/plugins/canvas/cards/notebook/page-view.tsx";
import { applyOps, resolveRefs } from "../../apps/desktop/src/canvas-records/changes.ts";
import type {
  CanvasOp,
  CanvasSnapshot,
  CanvasWriteResult,
  CardContent,
} from "../../apps/desktop/src/canvas-records/contract.ts";
import { useCanvas } from "../../apps/desktop/src/canvas-records/use-records.ts";
import { pageBlockRecords } from "../notebook-fixture.ts";

/**
 * The real page view and the real canvas store, with a stand-in for main whose answers
 * wait until the test lets them through. Typing, saving and main's answers can then
 * happen in any order, which is where typed text gets lost.
 */
const TAB = "00000000-0000-4000-8000-000000000001";
const CARD = "card0001";
const PAGE = "page0001";
const OTHER = "page0002";
const RUNS = Number(process.env.SCOPE_PROPERTY_RUNS) || 60;
const STEPS = 60;

type Lane = "canvas" | "ids" | "blobs";

function fakeMain(start: CardContent) {
  let content = start;
  let version = 1;
  let made = 0;
  const waiting: Record<Lane, (() => void)[]> = { canvas: [], ids: [], blobs: [] };
  const refused: string[] = [];
  const writes: CanvasOp[][] = [];
  /** Main does the work when asked. The answer reaches the page when the test says so. */
  const later = <T,>(lane: Lane, answer: T) =>
    new Promise<T>((resolve) => waiting[lane].push(() => resolve(answer)));
  const snapshot = (): CanvasSnapshot => ({
    board: { version: 1, cards: {} },
    // What main sends is a copy, as it is when it comes from another process.
    cards: {
      [CARD]: { type: "notebook", typeVersion: 1, version, content: structuredClone(content) },
    },
    history: {},
  });
  let refuseNext = false;
  const change = (ops: readonly CanvasOp[], label: string): CanvasWriteResult => {
    writes.push([...ops]);
    try {
      if (refuseNext) throw new Error("Main refused the change.");
      const named = resolveRefs(ops, () => `main${String(++made).padStart(4, "0")}`);
      content = applyOps(content, named.ops).content;
      version++;
      return { ok: true, version, refs: named.refs, replayedOver: [], kept: [], label };
    } catch (error) {
      refuseNext = false;
      refused.push((error as Error).message);
      return { ok: false, code: "invalid", message: (error as Error).message };
    }
  };
  (window as { scope?: Partial<ScopeBridge> }).scope = {
    canvasRead: () => later("canvas", snapshot()),
    canvasChange: (request) => later("canvas", change(request.ops, request.label)),
    canvasIds: ({ count }) =>
      later(
        "ids",
        Array.from({ length: count }, () => `pool${String(++made).padStart(4, "0")}`),
      ),
    canvasBlobPut: () => later("blobs", { blobId: "b".repeat(64), mime: "image/png", w: 4, h: 4 }),
    onCanvasChanged: () => () => {},
  };
  return {
    content: () => content,
    /** Main refuses the next change it is asked to make. */
    refuseNext: () => {
      refuseNext = true;
    },
    refused,
    writes,
    waiting: (lane: Lane) => waiting[lane].length,
    /** Lets the oldest waiting answer of a lane through, and the page react to it. */
    answer: async (lane: Lane) => {
      const next = waiting[lane].shift();
      if (!next) return false;
      await act(async () => {
        next();
        for (let i = 0; i < 20; i++) await Promise.resolve();
      });
      return true;
    },
  };
}

const notices: string[] = [];
/** Saves the page at once, as closing the tab does. */
let saveNow = () => {};

function Notebook({ pageId }: { pageId: string }) {
  const canvas = useCanvas(TAB, (text) => notices.push(text));
  const newId = useIdPool(TAB);
  const { write } = canvas;
  const save = useCallback(
    (label: string, ops: CanvasOp[]) => write({ card: CARD }, label, ops),
    [write],
  );
  const content = canvas.snapshot?.cards[CARD]?.content;
  const page = content?.[pageId] as PageRecord | undefined;
  if (!content || !page) return null;
  return (
    <NotebookPageView
      tabId={TAB}
      cardId={CARD}
      pageId={pageId}
      page={page}
      content={content}
      history={undefined}
      blobs={{ urls: {}, register: () => "" }}
      editable
      active
      sidebarHidden
      onToggleSidebar={() => {}}
      onBackToTree={() => {}}
      onSelectPage={() => {}}
      onOpenLightbox={() => {}}
      write={save}
      step={() => {}}
      newId={newId}
      onFlush={(flush) => {
        saveNow = flush;
        return () => {};
      }}
      onRegisterClosePopovers={() => () => {}}
    />
  );
}

const editor = () => screen.getByRole("textbox", { name: "Page text" });
const lineEls = () => [...editor().querySelectorAll<HTMLElement>("[data-line]")];
const shownLines = () => lineEls().map((el) => el.textContent ?? "");
const savedLines = (content: CardContent, pageId = PAGE) =>
  pageBlocks(content, pageId).map((block) =>
    "inlines" in block ? inlinePlainText(block.inlines) : `<${block.kind}>`,
  );

function firstText(el: Element): Node {
  return document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode() ?? el;
}

function putCaret(line: number, offset: number) {
  const node = firstText(lineEls()[line]!);
  document.getSelection()!.setBaseAndExtent(node, offset, node, offset);
}

/** The line the caret is in and how many characters of the line are before it. */
function caretPlace() {
  const { anchorNode, anchorOffset } = document.getSelection()!;
  const start = anchorNode instanceof Element ? anchorNode : anchorNode?.parentElement;
  const el = start?.closest<HTMLElement>("[data-line]");
  if (!el || !anchorNode) return null;
  const before = document.createRange();
  before.selectNodeContents(el);
  before.setEnd(anchorNode, anchorOffset);
  return { line: lineEls().indexOf(el), offset: before.toString().length };
}

function press(inputType: string, data: string | null = null) {
  act(() => {
    editor().dispatchEvent(
      new InputEvent("beforeinput", { inputType, data, bubbles: true, cancelable: true }),
    );
  });
}

/** Lets time pass, and the saves that were due reach main. */
async function wait(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

async function open(text: string, pageId = PAGE) {
  const page: PageRecord = { type: "page", order: "V", title: "Voyager" };
  const main = fakeMain({
    [PAGE]: page,
    [OTHER]: { ...page, order: "k", title: "Other" },
    ...pageBlockRecords(PAGE, text),
    ...pageBlockRecords(OTHER, "Other text", "oth"),
  });
  const view = render(<Notebook pageId={pageId} />);
  await main.answer("canvas");
  editor().focus();
  return { main, view };
}

/** Lets every timer run and every answer through until nothing is left to happen. */
async function settle(main: ReturnType<typeof fakeMain>) {
  for (let round = 0; round < 50; round++) {
    await wait(1000);
    const moved = [await main.answer("ids"), await main.answer("canvas")];
    if (!moved.some(Boolean) && vi.getTimerCount() === 0) return;
  }
  throw new Error("The page never stopped saving.");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  notices.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  delete (window as { scope?: unknown }).scope;
});

test("Enter while a save waits for main, then main's answer, then typing: the text lands on the new line", async () => {
  const { main } = await open("Hello");
  putCaret(0, 5);
  press("insertText", "!");
  await wait(600);
  expect(main.waiting("canvas")).toBe(1);

  fireEvent.keyDown(editor(), { key: "Enter" });
  await main.answer("canvas");
  press("insertText", "x");
  expect(shownLines()).toEqual(["Hello!", "x"]);
  expect(caretPlace()).toEqual({ line: 1, offset: 1 });

  await settle(main);
  expect(shownLines()).toEqual(["Hello!", "x"]);
  expect(savedLines(main.content())).toEqual(["Hello!", "x"]);
  expect(main.refused).toEqual([]);
});

test("main's answer in the middle of composed typing does not take the composed text away", async () => {
  const { main } = await open("Hello");
  putCaret(0, 5);
  press("insertText", "!");
  await wait(600);

  act(() => void fireEvent.compositionStart(editor()));
  // The browser draws composed text itself while the input method is open.
  const text = firstText(lineEls()[0]!) as Text;
  text.data = "Hello!に";
  document.getSelection()!.setBaseAndExtent(text, 7, text, 7);
  await main.answer("canvas");
  await main.answer("canvas");
  expect(shownLines()).toEqual(["Hello!に"]);
  act(() => void fireEvent.compositionEnd(editor(), { data: "に" }));
  expect(shownLines()).toEqual(["Hello!に"]);

  await settle(main);
  expect(shownLines()).toEqual(["Hello!に"]);
  expect(savedLines(main.content())).toEqual(["Hello!に"]);
});

test("a picture that finishes uploading after another page is opened is not put on that page", async () => {
  const { main, view } = await open("Hello");
  putCaret(0, 5);
  const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
  await act(async () => {
    fireEvent.paste(editor(), {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        files: [file],
        types: ["Files"],
        getData: () => "",
      },
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
  expect(main.waiting("blobs")).toBe(1);

  view.rerender(<Notebook pageId={OTHER} />);
  expect(shownLines()).toEqual(["Other text"]);
  await main.answer("blobs");
  await settle(main);

  expect(shownLines()).toEqual(["Other text"]);
  expect(savedLines(main.content(), OTHER)).toEqual(["Other text"]);
  expect(savedLines(main.content())).toEqual(["Hello"]);
  expect(Object.values(main.content()).filter((record) => record.type === "image")).toEqual([]);
});

test("a refused save of a new line shows the saved page again, and later typing is saved", async () => {
  const { main } = await open("Hello");
  putCaret(0, 5);
  // No reserved ID has arrived, so main has to name the new line.
  fireEvent.keyDown(editor(), { key: "Enter" });
  main.refuseNext();
  act(() => saveNow());
  await settle(main);
  expect(main.refused).toHaveLength(1);
  expect(notices).toHaveLength(1);
  expect(shownLines()).toEqual(["Hello"]);

  putCaret(0, 5);
  press("insertText", "!");
  fireEvent.keyDown(editor(), { key: "Enter" });
  press("insertText", "x");
  await settle(main);
  expect(shownLines()).toEqual(["Hello!", "x"]);
  expect(savedLines(main.content())).toEqual(["Hello!", "x"]);
});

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
  return { next, int: (max: number) => Math.floor(next() * max) };
}

/** A key the person presses, an answer from main, a save asked for at once, or time passing. */
type Step = string;

function someSteps(seed: number): Step[] {
  const random = seeded(seed);
  return Array.from({ length: STEPS }, () => {
    const roll = random.int(100);
    if (roll < 40) return "abcdefgh"[random.int(8)]!;
    if (roll < 52) return "Enter";
    if (roll < 60) return "Backspace";
    if (roll < 80) return "main";
    if (roll < 85) return "ids";
    if (roll < 90) return "save";
    return ["50ms", "300ms", "600ms"][random.int(3)]!;
  });
}

/** Plays the steps on a page that says Hello. Returns what went wrong, or null. */
async function play(steps: readonly Step[]): Promise<string | null> {
  const { main, view } = await open("Hello");
  // What the person typed, worked out without the editor.
  const lines = ["Hello"];
  let at = { line: 0, offset: 5 };
  putCaret(0, 5);
  const wrong = (when: string) => {
    const shown = JSON.stringify(shownLines());
    const caret = JSON.stringify(caretPlace());
    if (shown !== JSON.stringify(lines))
      return `${when} the page shows ${shown}, not ${JSON.stringify(lines)}`;
    if (caret !== JSON.stringify(at))
      return `${when} the caret is at ${caret}, not ${JSON.stringify(at)}`;
    return null;
  };
  try {
    for (const [index, step] of steps.entries()) {
      const line = lines[at.line]!;
      if (step === "Enter") {
        fireEvent.keyDown(editor(), { key: "Enter" });
        lines.splice(at.line, 1, line.slice(0, at.offset), line.slice(at.offset));
        at = { line: at.line + 1, offset: 0 };
      } else if (step === "Backspace") {
        press("deleteContentBackward");
        if (at.offset > 0) {
          lines[at.line] = line.slice(0, at.offset - 1) + line.slice(at.offset);
          at = { line: at.line, offset: at.offset - 1 };
        } else if (at.line > 0) {
          const offset = lines[at.line - 1]!.length;
          lines.splice(at.line - 1, 2, lines[at.line - 1]! + line);
          at = { line: at.line - 1, offset };
        }
      } else if (step === "main") await main.answer("canvas");
      else if (step === "ids") await main.answer("ids");
      else if (step === "save") act(() => saveNow());
      else if (step.endsWith("ms")) await wait(Number.parseInt(step, 10));
      else {
        press("insertText", step);
        lines[at.line] = line.slice(0, at.offset) + step + line.slice(at.offset);
        at = { line: at.line, offset: at.offset + 1 };
      }
      const problem = wrong(`After step ${index + 1} (${step})`);
      if (problem) return problem;
    }
    await settle(main);
    const saved = JSON.stringify(savedLines(main.content()));
    if (saved !== JSON.stringify(lines)) return `Main saved ${saved}, not ${JSON.stringify(lines)}`;
    if (main.refused.length) return `Main refused a save: ${main.refused[0]}`;
    if (notices.length) return `The page showed a notice: ${notices[0]}`;
    if (Object.keys(main.content()).some((id) => id.startsWith("$"))) return "Main saved a $ name";
    return wrong("Once everything was saved");
  } catch (error) {
    return `It threw: ${(error as Error).message}`;
  } finally {
    // The page saves once more as it closes. That save goes to this play's main, not the next.
    await act(async () => {
      view.unmount();
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
    delete (window as { scope?: unknown }).scope;
    vi.clearAllTimers();
    notices.length = 0;
  }
}

/** Drops steps one at a time while the rest still goes wrong, to leave a short list to read. */
async function shortest(steps: readonly Step[]): Promise<Step[]> {
  let kept = [...steps];
  for (let i = kept.length - 1; i >= 0; i--) {
    const without = kept.filter((_, index) => index !== i);
    if (await play(without)) kept = without;
  }
  return kept;
}

test("typing, Enter and Backspace in any order with main's answers never lose or move text", async () => {
  for (let seed = 1; seed <= RUNS; seed++) {
    const steps = someSteps(seed);
    const problem = await play(steps);
    if (!problem) continue;
    const short = await shortest(steps);
    expect.fail(`seed ${seed}: ${short.join(" ")}\n${(await play(short)) ?? problem}`);
  }
});
