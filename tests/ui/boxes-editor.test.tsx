import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useState } from "react";
import { describe, expect, test, vi } from "vite-plus/test";
import type { CanvasCamera, CanvasOp } from "../../apps/desktop/src/plugins/canvas/contract.ts";
import type {
  BoxesContent,
  BoxesRecord,
} from "../../apps/desktop/src/plugins/canvas/cards/boxes/contract.ts";
import { BoxesEditor } from "../../apps/desktop/src/plugins/canvas/cards/boxes/editor.tsx";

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

function dragPointer(
  target: Element,
  from: [number, number],
  to: [number, number],
  init: Partial<MouseEventInit> = {},
) {
  act(() => {
    target.dispatchEvent(pointerEvent("pointerdown", from[0], from[1], init));
    document.dispatchEvent(pointerEvent("pointermove", to[0], to[1], init));
    document.dispatchEvent(pointerEvent("pointerup", to[0], to[1], init));
  });
}

function tapPointer(target: Element, at: [number, number]) {
  act(() => {
    target.dispatchEvent(pointerEvent("pointerdown", at[0], at[1]));
    document.dispatchEvent(pointerEvent("pointerup", at[0], at[1]));
  });
}

function setBox(el: Element, left = 0, top = 0, width = 800, height = 600) {
  el.getBoundingClientRect = () => new DOMRect(left, top, width, height);
}

function applyOps(prev: BoxesContent, ops: CanvasOp[]): BoxesContent {
  const next: BoxesContent = { ...prev };
  for (const op of ops) {
    if (op.op === "del") delete next[op.id];
    else if (op.op === "put") next[op.id] = op.value as BoxesRecord;
    else if (op.op === "set") {
      const current = next[op.id];
      if (!current) continue;
      const merged: Record<string, unknown> = { ...current };
      for (const [k, v] of Object.entries(op.fields)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      next[op.id] = merged as BoxesRecord;
    }
  }
  return next;
}

type WriteCall = { label: string; ops: CanvasOp[] };

function EditorHarness({
  initialContent = {},
  initialCamera = { x: 0, y: 0, zoom: 1 },
  editable = true,
  onWrite,
  onCameraSpy,
  onStep,
}: {
  initialContent?: BoxesContent;
  initialCamera?: CanvasCamera;
  editable?: boolean;
  onWrite?: (call: WriteCall) => void;
  onCameraSpy?: (camera: CanvasCamera) => void;
  onStep?: (direction: "undo" | "redo") => void;
}) {
  const [content, setContent] = useState<BoxesContent>(initialContent);
  const [camera, setCamera] = useState<CanvasCamera>(initialCamera);
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
  const [seq] = useState(() => ({ value: 0 }));

  return (
    <div style={{ width: 800, height: 600 }}>
      <div ref={setTools} data-testid="card-tools" />
      <BoxesEditor
        cardId="card-1"
        content={content}
        editable={editable}
        active={true}
        camera={camera}
        onCamera={(next) => {
          onCameraSpy?.(next);
          setCamera(next);
        }}
        write={(label, ops) => {
          onWrite?.({ label, ops });
          setContent((prev) => applyOps(prev, ops));
        }}
        step={(dir) => onStep?.(dir)}
        newId={() => `rec-${++seq.value}`}
        onFlush={() => () => {}}
        tools={tools}
      />
    </div>
  );
}

const TWO_BOXES: BoxesContent = {
  b1: { type: "box", x: 100, y: 100, w: 120, h: 80, text: "Alpha", z: "a0" },
  b2: { type: "box", x: 360, y: 100, w: 120, h: 80, text: "Beta", z: "a1" },
};

const CONNECTED_BOXES: BoxesContent = {
  ...TWO_BOXES,
  b3: { type: "box", x: 360, y: 260, w: 120, h: 80, text: "Gamma", z: "a2" },
  c1: {
    type: "connector",
    from: { id: "b1", rx: 1, ry: 0.5 },
    to: { id: "b2", rx: 0, ry: 0.5 },
    z: "a3",
  },
};

describe("BoxesEditor CanvasSurface, grid, and BoardBar", () => {
  test("renders live CanvasSurfaceGrid CSS vars and shared BoardBar zoom/fit controls", async () => {
    const user = userEvent.setup();
    const onCameraSpy = vi.fn();
    const { container } = render(
      <EditorHarness initialContent={TWO_BOXES} onCameraSpy={onCameraSpy} />,
    );
    await act(settle);

    const surface = screen.getByLabelText("Diagram canvas");
    setBox(surface);
    const grid = container.querySelector<HTMLElement>('[data-slot="canvas-surface-grid"]')!;
    expect(grid.style.getPropertyValue("--canvas-x")).toBe("0px");
    expect(grid.style.getPropertyValue("--canvas-y")).toBe("0px");
    expect(grid.style.getPropertyValue("--canvas-zoom")).toBe("1");

    act(() => {
      surface.dispatchEvent(
        new WheelEvent("wheel", { deltaX: 40, deltaY: 25, bubbles: true, cancelable: true }),
      );
    });
    await act(settle);
    expect(grid.style.getPropertyValue("--canvas-x")).toBe("-40px");
    expect(grid.style.getPropertyValue("--canvas-y")).toBe("-25px");

    const fitBtn = screen.getByRole("button", { name: "Fit" });
    expect(fitBtn.getAttribute("title")).toBe("Fit diagram");

    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    await act(settle);
    expect(Number(grid.style.getPropertyValue("--canvas-zoom"))).toBeGreaterThan(1);

    await user.click(screen.getByRole("button", { name: "Zoom out" }));
    await act(settle);
    expect(Number(grid.style.getPropertyValue("--canvas-zoom"))).toBeCloseTo(1, 2);

    await user.click(fitBtn);
    await act(settle);
    expect(onCameraSpy).toHaveBeenCalled();
  });
});

describe("BoxesEditor draw, move, resize, and live connectors", () => {
  test("drawing a box or section on empty space commits a 20-unit snapped record", async () => {
    const user = userEvent.setup();
    const writes: WriteCall[] = [];
    render(<EditorHarness onWrite={(call) => writes.push(call)} />);
    await act(settle);

    const surface = screen.getByLabelText("Diagram canvas");
    setBox(surface);

    dragPointer(surface, [50, 50], [55, 55]);
    await act(settle);
    expect(writes).toHaveLength(0);

    dragPointer(surface, [103, 78], [257, 184]);
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].label).toBe("Add box");
    expect(writes[0].ops).toEqual([
      {
        op: "put",
        id: "rec-2",
        value: expect.objectContaining({ type: "box", x: 100, y: 80, w: 160, h: 100 }),
      },
    ]);

    writes.length = 0;
    await user.click(screen.getByRole("button", { name: "Section" }));
    await act(settle);
    dragPointer(surface, [40, 220], [280, 380]);
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].label).toBe("Add section");
    expect(writes[0].ops).toEqual([
      {
        op: "put",
        id: "rec-3",
        value: expect.objectContaining({ type: "section", x: 40, y: 220, w: 240, h: 160 }),
      },
    ]);
  });

  test("moving and resizing commits minimal changed fields, keeps connectors live, and Ctrl bypasses snap", async () => {
    const writes: WriteCall[] = [];
    const { container } = render(
      <EditorHarness initialContent={CONNECTED_BOXES} onWrite={(call) => writes.push(call)} />,
    );
    await act(settle);

    const surface = screen.getByLabelText("Diagram canvas");
    setBox(surface);
    const alpha = screen.getByLabelText("Alpha");
    const pathBefore = container
      .querySelector('[data-connector-id="c1"] .boxes-line')!
      .getAttribute("d");

    act(() => {
      alpha.dispatchEvent(pointerEvent("pointerdown", 140, 140));
      document.dispatchEvent(pointerEvent("pointermove", 183, 162));
    });
    await act(settle);
    expect(
      container.querySelector('[data-connector-id="c1"] .boxes-line')!.getAttribute("d"),
    ).not.toBe(pathBefore);

    act(() => {
      document.dispatchEvent(pointerEvent("pointerup", 183, 162));
    });
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].ops).toEqual([{ op: "set", id: "b1", fields: { x: 140, y: 120 } }]);

    writes.length = 0;
    dragPointer(screen.getByRole("button", { name: "Resize Alpha e" }), [260, 160], [298, 160]);
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].ops).toEqual([{ op: "set", id: "b1", fields: { w: 160 } }]);

    writes.length = 0;
    dragPointer(alpha, [150, 140], [163, 147], { ctrlKey: true });
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].ops).toEqual([{ op: "set", id: "b1", fields: { x: 153, y: 127 } }]);
  });
});

describe("BoxesEditor AnchorConnect drag and empty-space creation", () => {
  test("edge-strip drag connects two boxes, drag to empty space creates connected box, and Escape cancels", async () => {
    const writes: WriteCall[] = [];
    const { container } = render(
      <EditorHarness initialContent={TWO_BOXES} onWrite={(call) => writes.push(call)} />,
    );
    await act(settle);

    setBox(screen.getByLabelText("Diagram canvas"));
    const alpha = screen.getByLabelText("Alpha");
    tapPointer(alpha, [150, 140]);
    await act(settle);

    const eastStrip = container.querySelector<HTMLElement>('[data-strip="e-0"]')!;
    act(() => {
      eastStrip.dispatchEvent(pointerEvent("pointerdown", 220, 120));
      document.dispatchEvent(pointerEvent("pointermove", 360, 140));
    });
    await act(settle);
    expect(container.querySelector(".boxes-line-preview")).toBeTruthy();

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await act(settle);
    expect(container.querySelector(".boxes-line-preview")).toBeNull();
    expect(writes).toHaveLength(0);

    dragPointer(eastStrip, [220, 120], [360, 140]);
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].label).toBe("Connect Alpha to Beta");

    writes.length = 0;
    tapPointer(alpha, [150, 140]);
    await act(settle);
    dragPointer(
      container.querySelector<HTMLElement>('[data-strip="s-0"]')!,
      [140, 180],
      [160, 320],
    );
    await act(settle);

    const boxInput = screen.getByLabelText("Box text") as HTMLTextAreaElement;
    await userEvent.type(boxInput, "Service");
    act(() => {
      boxInput.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await act(settle);

    expect(writes).toHaveLength(1);
    expect(writes[0].label).toBe("Add box after Alpha");
    expect(writes[0].ops).toHaveLength(2);
    expect(writes[0].ops[0]).toMatchObject({
      op: "put",
      value: expect.objectContaining({ type: "box", text: "Service" }),
    });
  });
});

describe("BoxesEditor AnchorConnect tap and reattach", () => {
  test("tap on edge strip enters click-then-click mode and endpoint handle re-attaches connector", async () => {
    const writes: WriteCall[] = [];
    const { container } = render(
      <EditorHarness initialContent={CONNECTED_BOXES} onWrite={(call) => writes.push(call)} />,
    );
    await act(settle);

    setBox(screen.getByLabelText("Diagram canvas"));
    tapPointer(screen.getByLabelText("Alpha"), [150, 140]);
    await act(settle);

    tapPointer(container.querySelector<HTMLElement>('[data-strip="e-0"]')!, [220, 120]);
    await act(settle);
    expect(container.querySelector('[data-connecting="click"]')).toBeTruthy();

    tapPointer(screen.getByLabelText("Gamma"), [380, 300]);
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].label).toBe("Connect Alpha to Gamma");

    writes.length = 0;
    tapPointer(container.querySelector('[data-connector-id="c1"] .boxes-line-hit')!, [290, 140]);
    await act(settle);

    dragPointer(
      screen.getByRole("button", { name: "Reattach connector end" }),
      [360, 140],
      [360, 300],
    );
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].ops).toEqual([
      { op: "set", id: "c1", fields: { to: expect.objectContaining({ id: "b3" }) } },
    ]);
  });
});

describe("BoxesEditor KindPicker, ArrowControls, and agent readiness", () => {
  const agent = createAgent();

  test("KindPicker filters/selects a box kind and ArrowControls toggles arrowheads & labels", async () => {
    const user = userEvent.setup();
    const writes: WriteCall[] = [];
    const { container } = render(
      <EditorHarness initialContent={CONNECTED_BOXES} onWrite={(call) => writes.push(call)} />,
    );
    await act(settle);

    setBox(screen.getByLabelText("Diagram canvas"));
    await user.dblClick(screen.getByLabelText("Alpha"));
    await act(settle);

    await user.click(screen.getByRole("button", { name: "Change kind" }));
    await act(settle);
    await user.type(screen.getByLabelText("Find a box kind"), "Data");
    await act(settle);
    await user.click(screen.getByText("Database"));
    await act(settle);
    expect(writes).toHaveLength(1);
    expect(writes[0].ops).toEqual([{ op: "set", id: "b1", fields: { kind: "database" } }]);

    writes.length = 0;
    const lineHit = container.querySelector('[data-connector-id="c1"] .boxes-line-hit')!;
    tapPointer(lineHit, [290, 140]);
    tapPointer(lineHit, [290, 140]);
    await act(settle);

    await user.type(screen.getByLabelText("Connector label"), "calls{Enter}");
    await act(settle);
    expect(writes.at(-1)?.ops).toEqual([{ op: "set", id: "c1", fields: { label: "calls" } }]);

    const startArrow = screen.getByRole("button", { name: "Arrow at start" });
    const endArrow = screen.getByRole("button", { name: "Arrow at end" });
    startArrow.focus();
    await user.keyboard("{ArrowRight}");
    await act(settle);
    expect(document.activeElement).toBe(endArrow);

    await user.click(startArrow);
    await act(settle);
    expect(writes.at(-1)?.ops).toEqual([{ op: "set", id: "c1", fields: { arrowStart: true } }]);
  });

  test("createAgent discovers all BoxesEditor toolbar, canvas, and BoardBar controls with valid labels", async () => {
    render(<EditorHarness initialContent={CONNECTED_BOXES} />);
    await act(settle);

    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    expect(components.length).toBeGreaterThan(0);
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }
    expect(components.map((entry) => entry.label)).toEqual(
      expect.arrayContaining([
        "Diagram canvas",
        "Diagram items",
        "Diagram connectors",
        "Section",
        "Delete selected",
        "Zoom out",
        "Zoom in",
        "Fit",
      ]),
    );
  });
});
