import { act, render, screen } from "@testing-library/react";
import { checkServer, mount, settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useState } from "react";
import { describe, expect, test, vi } from "vite-plus/test";
import {
  canvasItems,
  changedCanvasFields,
  type CanvasFrame,
  type CanvasResizeEdge,
} from "../../../apps/desktop/src/renderer/primitives/canvas-items.ts";
import {
  CanvasItems,
  CanvasItemsGuide,
  CanvasItemsHandle,
  CanvasItemsItem,
  CanvasItemsTitleInput,
} from "../../../apps/desktop/src/renderer/primitives/canvas-items-react.tsx";

function pointerEvent(
  type: string,
  clientX = 0,
  clientY = 0,
  init: Partial<MouseEventInit> = {},
): PointerEvent {
  const Ctor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX,
    clientY,
    ...init,
  }) as PointerEvent;
  return Object.defineProperties(event, {
    pointerId: { configurable: true, value: 1 },
    pointerType: { configurable: true, value: "mouse" },
    isPrimary: { configurable: true, value: true },
    movementX: { configurable: true, value: 0 },
    movementY: { configurable: true, value: 0 },
  });
}

const DEFAULT_FRAMES: Record<string, CanvasFrame> = {
  a: { x: 100, y: 80, width: 200, height: 120 },
  b: { x: 400, y: 200, width: 160, height: 100 },
};

const ALL_EDGES: readonly CanvasResizeEdge[] = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];

function makeMarkup(handles: readonly CanvasResizeEdge[] = ALL_EDGES) {
  const aHandles = handles
    .map((h) => `<handle id="a-${h}" box="a" handle="${h}" aria-label="Resize A ${h}"></handle>`)
    .join("");
  return `<root aria-label="Canvas">
    <item value="a" aria-label="Card A">Card A<title-input id="title-a" box="a"></title-input>${aHandles}</item>
    <item value="b" aria-label="Card B">Card B<title-input id="title-b" box="b"></title-input></item>
    <guide id="gx-0" axis="x" index="0"></guide>
    <guide id="gy-0" axis="y" index="0"></guide>
  </root>`;
}

describe("canvasItems selection and pointer move", () => {
  test("single click, additive Shift+click, root clear, and Ctrl+A select all", async () => {
    const onSelectedChange = vi.fn();
    const view = mount(
      canvasItems,
      { defaultFrames: DEFAULT_FRAMES, onSelectedChange },
      makeMarkup(),
    );
    try {
      const a = view.part("item", "a")!;
      const b = view.part("item", "b")!;

      a.dispatchEvent(pointerEvent("pointerdown", 120, 100));
      document.dispatchEvent(pointerEvent("pointerup", 120, 100));
      await view.settle();
      expect(view.state.selected).toEqual(["a"]);
      expect(a.hasAttribute("data-selected")).toBe(true);
      expect(b.hasAttribute("data-selected")).toBe(false);

      b.dispatchEvent(pointerEvent("pointerdown", 420, 220, { shiftKey: true }));
      document.dispatchEvent(pointerEvent("pointerup", 420, 220, { shiftKey: true }));
      await view.settle();
      expect(view.state.selected).toEqual(["a", "b"]);
      expect(b.hasAttribute("data-selected")).toBe(true);

      a.dispatchEvent(pointerEvent("pointerdown", 120, 100, { shiftKey: true }));
      document.dispatchEvent(pointerEvent("pointerup", 120, 100, { shiftKey: true }));
      await view.settle();
      expect(view.state.selected).toEqual(["b"]);

      view.root.dispatchEvent(pointerEvent("pointerdown", 10, 10));
      document.dispatchEvent(pointerEvent("pointerup", 10, 10));
      await view.settle();
      expect(view.state.selected).toEqual([]);

      view.root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true }),
      );
      await view.settle();
      expect(view.state.selected).toEqual(["a", "b"]);
    } finally {
      view.unmount();
    }
  });

  test("pointer move snaps with guides, preserves width/height, commits only x/y, and Ctrl bypasses snap", async () => {
    const onCommit = vi.fn();
    const onDraftChange = vi.fn();
    const snapMove = vi.fn(({ dx, dy }: { dx: number; dy: number }) => ({
      dx: Math.round(dx / 20) * 20,
      dy: Math.round(dy / 20) * 20,
      guides: [{ x1: 140, y1: 80, x2: 140, y2: 300 }],
    }));

    const view = mount(
      canvasItems,
      { defaultFrames: DEFAULT_FRAMES, snapMove, onCommit, onDraftChange },
      makeMarkup(),
    );
    try {
      const a = view.part("item", "a")!;
      const gx = view.part("guide", "gx-0")!;
      const gy = view.part("guide", "gy-0")!;
      expect(gx.hasAttribute("hidden")).toBe(true);

      a.dispatchEvent(pointerEvent("pointerdown", 120, 100));
      document.dispatchEvent(pointerEvent("pointermove", 157, 123));
      await view.settle();

      expect(snapMove).toHaveBeenCalled();
      expect(view.state.moveDraft).toMatchObject({ keys: ["a"], dx: 40, dy: 20 });
      expect(a.hasAttribute("data-dragging")).toBe(true);
      expect(gx.hasAttribute("hidden")).toBe(false);
      expect(gx.hasAttribute("data-active")).toBe(true);
      expect(gx.style.left).toBe("140px");
      expect(gy.hasAttribute("hidden")).toBe(true);
      expect(onDraftChange).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "move" }),
        expect.anything(),
      );

      document.dispatchEvent(pointerEvent("pointerup", 157, 123));
      await view.settle();

      expect(view.state.moveDraft).toBeNull();
      expect(gx.hasAttribute("hidden")).toBe(true);
      expect(onDraftChange).toHaveBeenLastCalledWith(null, expect.anything());
      expect(view.state.frames.a).toEqual({ x: 140, y: 100, width: 200, height: 120 });
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit.mock.calls[0]?.[0]).toEqual({ a: { x: 140, y: 100 } });
      expect(onCommit.mock.calls[0]?.[0].a).not.toHaveProperty("width");
      expect(onCommit.mock.calls[0]?.[0].a).not.toHaveProperty("height");
      expect(onCommit.mock.calls[0]?.[1]).toMatchObject({
        kind: "move",
        keys: ["a"],
        reason: "drag",
      });

      snapMove.mockClear();
      onCommit.mockClear();
      a.dispatchEvent(pointerEvent("pointerdown", 150, 110));
      document.dispatchEvent(pointerEvent("pointermove", 163, 127, { ctrlKey: true }));
      await view.settle();
      expect(snapMove).not.toHaveBeenCalled();
      expect(gx.hasAttribute("hidden")).toBe(true);

      document.dispatchEvent(pointerEvent("pointerup", 163, 127, { ctrlKey: true }));
      await view.settle();
      expect(view.state.frames.a).toEqual({ x: 153, y: 117, width: 200, height: 120 });
      expect(onCommit.mock.calls[0]?.[0]).toEqual({ a: { x: 153, y: 117 } });
    } finally {
      view.unmount();
    }
  });

  test("dragging one item of a multi-selection moves all selected items in one commit", async () => {
    const onCommit = vi.fn();
    const view = mount(
      canvasItems,
      { defaultFrames: DEFAULT_FRAMES, defaultSelected: ["a", "b"], onCommit },
      makeMarkup(),
    );
    try {
      const a = view.part("item", "a")!;
      a.dispatchEvent(pointerEvent("pointerdown", 120, 100));
      document.dispatchEvent(pointerEvent("pointermove", 150, 140));
      document.dispatchEvent(pointerEvent("pointerup", 150, 140));
      await view.settle();

      expect(view.state.frames).toEqual({
        a: { x: 130, y: 120, width: 200, height: 120 },
        b: { x: 430, y: 240, width: 160, height: 100 },
      });
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith(
        { a: { x: 130, y: 120 }, b: { x: 430, y: 240 } },
        expect.objectContaining({ kind: "move", keys: ["a", "b"], reason: "drag" }),
      );
    } finally {
      view.unmount();
    }
  });

  test("optimistic frames write survives stale controlled frames until a new host snapshot arrives", async () => {
    const onCommit = vi.fn();
    const initial: Record<string, CanvasFrame> = {
      a: { x: 100, y: 80, width: 200, height: 120 },
    };
    const renderBoard = (frames: Record<string, CanvasFrame>, zoom = 1) => (
      <CanvasItems aria-label="Optimistic board" frames={frames} zoom={zoom} onCommit={onCommit}>
        <CanvasItemsItem value="a" aria-label="Card A">
          A
        </CanvasItemsItem>
      </CanvasItems>
    );
    const { rerender } = render(renderBoard(initial));
    const a = screen.getByLabelText("Card A");

    a.dispatchEvent(pointerEvent("pointerdown", 110, 90));
    document.dispatchEvent(pointerEvent("pointermove", 160, 130));
    document.dispatchEvent(pointerEvent("pointerup", 160, 130));
    await act(settle);

    expect(a.style.left).toBe("150px");
    expect(a.style.top).toBe("120px");
    expect(onCommit).toHaveBeenCalledTimes(1);

    rerender(renderBoard(initial, 1.5));
    await act(settle);
    expect(a.style.left).toBe("150px");
    expect(a.style.top).toBe("120px");

    const hostSnapshot: Record<string, CanvasFrame> = {
      a: { x: 155, y: 125, width: 200, height: 120 },
    };
    rerender(renderBoard(hostSnapshot, 1.5));
    await act(settle);
    expect(a.style.left).toBe("155px");
    expect(a.style.top).toBe("125px");
  });
});

describe("canvasItems resize, draw-a-box, inline edit, nudge, and Escape", () => {
  test("4-corner and 8-handle resize commits only changed fields per handle", async () => {
    const cases: Array<[CanvasResizeEdge, number, number, Record<string, number>, string[]]> = [
      ["se", 30, 20, { width: 230, height: 140 }, ["x", "y"]],
      ["nw", -20, -15, { x: 80, y: 65, width: 220, height: 135 }, []],
      ["ne", 25, -10, { y: 70, width: 225, height: 130 }, ["x"]],
      ["sw", -15, 25, { x: 85, width: 215, height: 145 }, ["y"]],
      ["e", 40, 0, { width: 240, height: 120 }, ["x", "y"]],
      ["w", -30, 0, { x: 70, width: 230, height: 120 }, ["y"]],
      ["n", 0, -25, { y: 55, width: 200, height: 145 }, ["x"]],
      ["s", 0, 35, { width: 200, height: 155 }, ["x", "y"]],
    ];

    for (const [edge, dx, dy, expectedPatch, forbiddenKeys] of cases) {
      const onCommit = vi.fn();
      const view = mount(canvasItems, { defaultFrames: DEFAULT_FRAMES, onCommit }, makeMarkup());
      try {
        const handle = view.part("handle", `a-${edge}`)!;
        handle.dispatchEvent(pointerEvent("pointerdown", 200, 200));
        document.dispatchEvent(pointerEvent("pointermove", 200 + dx, 200 + dy));
        await view.settle();
        expect(view.part("item", "a")!.getAttribute("data-resizing")).toBe(edge);

        document.dispatchEvent(pointerEvent("pointerup", 200 + dx, 200 + dy));
        await view.settle();

        expect(onCommit).toHaveBeenCalledTimes(1);
        const patch = onCommit.mock.calls[0]?.[0].a;
        expect(patch).toEqual(expectedPatch);
        for (const forbidden of forbiddenKeys) {
          expect(patch).not.toHaveProperty(forbidden);
        }
        expect(onCommit.mock.calls[0]?.[1]).toMatchObject({
          kind: "resize",
          keys: ["a"],
          handle: edge,
        });
      } finally {
        view.unmount();
      }
    }

    const cornersOnly = mount(
      canvasItems,
      { defaultFrames: DEFAULT_FRAMES, handles: ["nw", "ne", "sw", "se"] },
      makeMarkup(),
    );
    try {
      expect(cornersOnly.part("handle", "a-se")?.isConnected).toBe(true);
      expect(cornersOnly.part("handle", "a-n")?.isConnected).toBe(false);
      expect(cornersOnly.part("handle", "a-e")?.isConnected).toBe(false);
    } finally {
      cornersOnly.unmount();
    }

    const snapResize = vi.fn((box: CanvasFrame) => ({
      ...box,
      width: Math.round(box.width / 20) * 20,
      guides: [
        {
          x1: box.x + Math.round(box.width / 20) * 20,
          y1: 0,
          x2: box.x + Math.round(box.width / 20) * 20,
          y2: 200,
        },
      ],
    }));
    const snapped = mount(canvasItems, { defaultFrames: DEFAULT_FRAMES, snapResize }, makeMarkup());
    try {
      const se = snapped.part("handle", "a-se")!;
      const gx = snapped.part("guide", "gx-0")!;
      se.dispatchEvent(pointerEvent("pointerdown", 300, 200));
      document.dispatchEvent(pointerEvent("pointermove", 329, 200));
      await snapped.settle();
      expect(snapResize).toHaveBeenCalled();
      expect(gx.hasAttribute("hidden")).toBe(false);
      document.dispatchEvent(pointerEvent("pointerup", 329, 200));
      await snapped.settle();
      expect(snapped.state.frames.a.width).toBe(220);

      snapResize.mockClear();
      se.dispatchEvent(pointerEvent("pointerdown", 320, 200));
      document.dispatchEvent(pointerEvent("pointermove", 333, 200, { metaKey: true }));
      await snapped.settle();
      expect(snapResize).not.toHaveBeenCalled();
      expect(gx.hasAttribute("hidden")).toBe(true);
      document.dispatchEvent(pointerEvent("pointerup", 333, 200, { metaKey: true }));
      await snapped.settle();
      expect(snapped.state.frames.a.width).toBe(233);
    } finally {
      snapped.unmount();
    }
  });

  test("surfacePointerdown draw-a-box commits valid draws and rejects undersized draws", async () => {
    const onCommit = vi.fn();
    const view = mount(
      canvasItems,
      {
        defaultFrames: DEFAULT_FRAMES,
        min: { width: 120, height: 80 },
        minDrawSize: { width: 24, height: 24 },
        onCommit,
      },
      makeMarkup(),
    );
    try {
      const smallDown = pointerEvent("pointerdown", 50, 50);
      view.api.startDraw(smallDown, "tiny", { x: 50, y: 50 }, view.root);
      document.dispatchEvent(pointerEvent("pointermove", 60, 60));
      document.dispatchEvent(pointerEvent("pointerup", 60, 60));
      await view.settle();
      expect(onCommit).not.toHaveBeenCalled();
      expect(view.state.frames.tiny).toBeUndefined();

      const validDown = pointerEvent("pointerdown", 20, 30);
      view.api.startDraw(validDown, "drawn", { x: 20, y: 30 }, view.root);
      document.dispatchEvent(pointerEvent("pointermove", 100, 80));
      await view.settle();
      expect(view.api.draft()?.kind).toBe("draw");

      document.dispatchEvent(pointerEvent("pointerup", 100, 80));
      await view.settle();
      expect(view.state.frames.drawn).toEqual({ x: 20, y: 30, width: 80, height: 50 });
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit.mock.calls[0]?.[0]).toEqual({
        drawn: { x: 20, y: 30, width: 80, height: 50 },
      });
      expect(onCommit.mock.calls[0]?.[1]).toMatchObject({ kind: "draw", keys: ["drawn"] });
    } finally {
      view.unmount();
    }
  });

  test("inline edit opens only on F2 or dblclick, never Enter or printable keys", async () => {
    const onRename = vi.fn();
    const onOpen = vi.fn();
    render(
      <CanvasItems
        aria-label="Inline edit board"
        defaultFrames={DEFAULT_FRAMES}
        titles={{ a: "Alpha", b: "Beta" }}
        onRename={onRename}
        onOpen={onOpen}
      >
        <CanvasItemsItem value="a" aria-label="Card A">
          <span>Alpha</span>
          <CanvasItemsTitleInput id="title-a" box="a" aria-label="Edit Card A" />
        </CanvasItemsItem>
        <CanvasItemsItem value="b" aria-label="Card B">
          <span>Beta</span>
          <CanvasItemsTitleInput id="title-b" box="b" aria-label="Edit Card B" />
        </CanvasItemsItem>
      </CanvasItems>,
    );

    const a = screen.getByLabelText("Card A");
    a.focus();

    a.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }));
    await act(settle);
    expect(screen.queryByLabelText("Edit Card A")).toBeNull();

    a.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await act(settle);
    expect(screen.queryByLabelText("Edit Card A")).toBeNull();
    expect(onOpen).toHaveBeenCalledWith("a", expect.any(Event));

    a.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true, cancelable: true }));
    await act(settle);
    const input = screen.getByLabelText("Edit Card A") as HTMLInputElement;
    expect(input.value).toBe("Alpha");

    input.value = "Renamed Alpha";
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await act(settle);
    expect(screen.queryByLabelText("Edit Card A")).toBeNull();
    expect(onRename).toHaveBeenCalledWith(
      "a",
      "Renamed Alpha",
      expect.objectContaining({ reason: "enter-key" }),
    );

    onRename.mockClear();
    a.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await act(settle);
    const input2 = screen.getByLabelText("Edit Card A") as HTMLInputElement;
    input2.value = "Discarded";
    input2.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await act(settle);
    expect(screen.queryByLabelText("Edit Card A")).toBeNull();
    expect(onRename).not.toHaveBeenCalled();

    a.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    await act(settle);
    const input3 = screen.getByLabelText("Edit Card A") as HTMLInputElement;
    input3.value = "Blur Commit";
    input3.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    await act(settle);
    expect(screen.queryByLabelText("Edit Card A")).toBeNull();
    expect(onRename).toHaveBeenCalledWith(
      "a",
      "Blur Commit",
      expect.objectContaining({ reason: "focus-out" }),
    );
  });

  test("plain-arrow nudge vs Alt+Arrow nudge, undo/redo shortcuts, and Escape cancel mid-drag", async () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    const onRedo = vi.fn();

    const boardView = mount(
      canvasItems,
      {
        defaultFrames: DEFAULT_FRAMES,
        nudgeStep: 10,
        largeNudgeStep: 50,
        onCommit,
        onUndo,
        onRedo,
      },
      makeMarkup(),
    );
    try {
      const a = boardView.part("item", "a")!;
      a.focus();
      await boardView.keys("ArrowRight");
      expect(boardView.state.frames.a.x).toBe(100);
      expect(onCommit).not.toHaveBeenCalled();

      await boardView.keys("Alt+ArrowRight");
      expect(boardView.state.frames.a).toEqual({ x: 110, y: 80, width: 200, height: 120 });
      expect(onCommit).toHaveBeenLastCalledWith(
        { a: { x: 110, y: 80 } },
        expect.objectContaining({ kind: "move", keys: ["a"], reason: "move-key" }),
      );

      boardView.root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
      boardView.root.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(onUndo).toHaveBeenCalledTimes(1);
      expect(onRedo).toHaveBeenCalledTimes(1);
    } finally {
      boardView.unmount();
    }

    onCommit.mockClear();
    const boxesView = mount(
      canvasItems,
      {
        defaultFrames: DEFAULT_FRAMES,
        nudgeWithPlainArrows: true,
        nudgeStep: 20,
        largeNudgeStep: 100,
        onCommit,
      },
      makeMarkup(),
    );
    try {
      const a = boxesView.part("item", "a")!;
      a.focus();
      await boxesView.keys("ArrowDown");
      expect(boxesView.state.frames.a).toEqual({ x: 100, y: 100, width: 200, height: 120 });
      await boxesView.keys("Shift+ArrowRight");
      expect(boxesView.state.frames.a).toEqual({ x: 200, y: 100, width: 200, height: 120 });
      expect(onCommit).toHaveBeenLastCalledWith(
        { a: { x: 200, y: 100 } },
        expect.objectContaining({ kind: "move", keys: ["a"], reason: "move-key" }),
      );

      onCommit.mockClear();
      a.dispatchEvent(pointerEvent("pointerdown", 210, 110));
      document.dispatchEvent(pointerEvent("pointermove", 280, 190));
      await boxesView.settle();
      expect(boxesView.state.moveDraft).not.toBeNull();

      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await boxesView.settle();
      expect(boxesView.state.moveDraft).toBeNull();
      expect(boxesView.state.frames.a).toEqual({ x: 200, y: 100, width: 200, height: 120 });
      expect(onCommit).not.toHaveBeenCalled();
    } finally {
      boxesView.unmount();
    }
  });

  test("changedCanvasFields helper computes minimal patches", () => {
    const start = { x: 10, y: 20, width: 100, height: 60 };
    expect(changedCanvasFields(start, start, "move")).toBeUndefined();
    expect(changedCanvasFields(start, { ...start, x: 30 }, "move")).toEqual({ x: 30, y: 20 });
    expect(changedCanvasFields(start, { ...start, width: 140 }, "resize", "e")).toEqual({
      width: 140,
      height: 60,
    });
    expect(
      changedCanvasFields(start, { x: 0, y: 20, width: 110, height: 60 }, "resize", "w"),
    ).toEqual({
      x: 0,
      width: 110,
      height: 60,
    });
    expect(changedCanvasFields(undefined, start, "draw")).toEqual(start);
  });
});

describe("canvasItems server rendering and agent readiness", () => {
  const agent = createAgent();

  test("checkServer renders canvas-items parts without browser globals", () => {
    const html = checkServer(
      canvasItems,
      { defaultFrames: DEFAULT_FRAMES, defaultSelected: ["a"] },
      makeMarkup(["nw", "ne", "sw", "se"]),
    );
    expect(html).toContain('data-slot="canvas-items"');
    expect(html).toContain('data-slot="canvas-items-item"');
    expect(html).toContain('data-slot="canvas-items-handle"');
    expect(html).toContain("left:100px");
  });

  test("an agent discovers CanvasItems and runs select, clearSelection, moveBy, resizeTo, startEdit, commitEdit, cancelEdit", async () => {
    const onRename = vi.fn();
    function DemoBoard() {
      const [frames, setFrames] = useState<Record<string, CanvasFrame>>(DEFAULT_FRAMES);
      const [selected, setSelected] = useState<string[]>([]);
      const [titles, setTitles] = useState<Record<string, string>>({ a: "Alpha", b: "Beta" });
      return (
        <CanvasItems
          aria-label="Project board"
          frames={frames}
          onFramesChange={setFrames}
          selected={selected}
          onSelectedChange={setSelected}
          titles={titles}
          onRename={(id, text) => {
            onRename(id, text);
            setTitles((prev) => ({ ...prev, [id]: text }));
          }}
        >
          {Object.entries(frames).map(([id]) => (
            <CanvasItemsItem key={id} value={id} aria-label={titles[id]}>
              <span>{titles[id]}</span>
              <CanvasItemsTitleInput box={id} aria-label={`Edit ${titles[id]}`} />
              <CanvasItemsHandle
                id={`${id}-se`}
                box={id}
                handle="se"
                aria-label={`Resize ${titles[id]}`}
              />
            </CanvasItemsItem>
          ))}
          <CanvasItemsGuide id="gx-0" axis="x" index={0} />
        </CanvasItems>
      );
    }

    render(<DemoBoard />);
    await act(settle);

    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }
    const board = components.find((entry) => entry.label === "Project board");
    expect(board?.actions).toEqual(
      expect.arrayContaining([
        "select",
        "clearSelection",
        "moveBy",
        "resizeTo",
        "startEdit",
        "commitEdit",
        "cancelEdit",
      ]),
    );

    const run = (action: string, args: unknown[]) =>
      agent.act({ steps: [{ ref: "Project board", action, args }] });

    expect((await run("select", ["a"])).ok).toBe(true);
    expect(screen.getByLabelText("Alpha").hasAttribute("data-selected")).toBe(true);

    expect((await run("moveBy", [["a"], 30, 15])).ok).toBe(true);
    expect(screen.getByLabelText("Alpha").style.left).toBe("130px");
    expect(screen.getByLabelText("Alpha").style.top).toBe("95px");

    expect((await run("resizeTo", ["a", { x: 130, y: 95, width: 260, height: 150 }])).ok).toBe(
      true,
    );
    expect(screen.getByLabelText("Alpha").style.width).toBe("260px");
    expect(screen.getByLabelText("Alpha").style.height).toBe("150px");

    expect((await run("startEdit", ["a"])).ok).toBe(true);
    expect((await run("commitEdit", ["Gamma"])).ok).toBe(true);
    expect(onRename).toHaveBeenCalledWith("a", "Gamma");

    expect((await run("startEdit", ["b"])).ok).toBe(true);
    expect((await run("cancelEdit", [])).ok).toBe(true);

    expect((await run("clearSelection", [])).ok).toBe(true);
    expect(screen.getByLabelText("Gamma").hasAttribute("data-selected")).toBe(false);
  });
});
