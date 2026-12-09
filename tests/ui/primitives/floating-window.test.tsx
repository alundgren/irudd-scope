import { act, fireEvent, render, screen } from "@testing-library/react";
import { checkDirection, checkServer, mount, settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useState } from "react";
import { describe, expect, test, vi } from "vite-plus/test";
import type { OverlayPosition } from "../../../apps/desktop/src/workspace/contract.ts";
import { FloatingOverlay } from "../../../apps/desktop/src/renderer/components/ui/floating-overlay.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../apps/desktop/src/renderer/components/ui/select.tsx";
import {
  floatingWindow,
  type FloatingBox,
  type FloatingMeasurement,
  type FloatingResizeEdge,
} from "../../../apps/desktop/src/renderer/primitives/floating-window.ts";
import {
  FloatingWindow,
  FloatingWindowContent,
  FloatingWindowMaximizeTrigger,
  FloatingWindowMoveHandle,
  FloatingWindowResizeHandle,
  FloatingWindowShield,
  FloatingWindowTitlebar,
} from "../../../apps/desktop/src/renderer/primitives/floating-window-react.tsx";

const DEFAULT_BOX: FloatingBox = { x: 100, y: 80, width: 240, height: 180 };

function pointerEvent(type: string, clientX = 0, clientY = 0): PointerEvent {
  const Ctor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: 1,
    clientX,
    clientY,
  }) as PointerEvent;
  return Object.defineProperties(event, {
    pointerId: { configurable: true, value: 1 },
    pointerType: { configurable: true, value: "mouse" },
    isPrimary: { configurable: true, value: true },
    movementX: { configurable: true, value: 0 },
    movementY: { configurable: true, value: 0 },
  });
}

const DEFAULT_BOUNDS = { left: 0, top: 0, right: 800, bottom: 600 };
const DEFAULT_SELF = { left: 100, top: 80, right: 340, bottom: 260 };
const defaultMeasure =
  (bounds = DEFAULT_BOUNDS, self = DEFAULT_SELF): (() => FloatingMeasurement) =>
  () => ({ bounds, self });

const HANDLES = ["n", "e", "s", "w", "ne", "nw", "se", "sw"]
  .map((e) => `<resize-handle id="${e}" edge="${e}" aria-label="Resize ${e}"></resize-handle>`)
  .join("");

const FULL_MARKUP = `<root aria-label="Inspector"><titlebar>Title<button type="button">Close</button></titlebar><move-handle aria-label="Move window">Move</move-handle><maximize-trigger aria-label="Maximize window">Max</maximize-trigger><content><button type="button">Action</button></content><shield></shield>${HANDLES}</root>`;

function spyResizeObserver() {
  const Original = globalThis.ResizeObserver;
  const callbacks: ResizeObserverCallback[] = [];
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      callbacks.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  return {
    trigger: () => callbacks.forEach((cb) => cb([], {} as ResizeObserver)),
    restore: () => Object.assign(globalThis, { ResizeObserver: Original }),
  };
}

async function pointerDrag(el: Element, fromX: number, fromY: number, dx: number, dy: number) {
  el.dispatchEvent(pointerEvent("pointerdown", fromX, fromY));
  document.dispatchEvent(pointerEvent("pointermove", fromX + dx, fromY + dy));
  document.dispatchEvent(pointerEvent("pointerup", fromX + dx, fromY + dy));
  await settle();
}

describe("floatingWindow pointer drag and 8-edge resize", () => {
  test("pointer move from titlebar has 1px precision and toggles shield/data-dragging live", async () => {
    const onBoxChange = vi.fn();
    const view = mount(
      floatingWindow,
      { defaultBox: DEFAULT_BOX, measure: defaultMeasure(), onBoxChange },
      FULL_MARKUP,
    );
    try {
      const titlebar = view.part("titlebar")!;
      const shield = view.part("shield")!;
      expect(shield.hasAttribute("data-active")).toBe(false);

      titlebar.dispatchEvent(pointerEvent("pointerdown", 120, 90));
      document.dispatchEvent(pointerEvent("pointermove", 137, 113));
      await view.settle();

      expect(view.state.draft).not.toBeNull();
      expect(view.root.hasAttribute("data-dragging")).toBe(true);
      expect(view.root.hasAttribute("data-resizing")).toBe(false);
      expect(shield.hasAttribute("data-active")).toBe(true);
      expect(onBoxChange).not.toHaveBeenCalled();

      document.dispatchEvent(pointerEvent("pointerup", 137, 113));
      await view.settle();

      expect(view.state.draft).toBeNull();
      expect(view.root.hasAttribute("data-dragging")).toBe(false);
      expect(shield.hasAttribute("data-active")).toBe(false);
      expect(view.state.box).toEqual({ x: 117, y: 103, width: 240, height: 180 });
      expect(onBoxChange).toHaveBeenCalledTimes(1);
      expect(onBoxChange.mock.calls[0]?.[1]).toMatchObject({ reason: "drag" });
    } finally {
      view.unmount();
    }
  });

  test("dragFromFrame drags frame while ignoring interactive children and content", async () => {
    const view = mount(
      floatingWindow,
      { defaultBox: DEFAULT_BOX, dragFromFrame: true, measure: defaultMeasure() },
      FULL_MARKUP,
    );
    try {
      await pointerDrag(view.root.querySelector("button")!, 110, 90, 40, 30);
      expect(view.state.box).toEqual(DEFAULT_BOX);

      await pointerDrag(view.part("content")!, 150, 140, 40, 40);
      expect(view.state.box).toEqual(DEFAULT_BOX);

      await view.drag(view.root, { by: { x: 25, y: 15 } });
      await view.settle();
      expect(view.state.box).toEqual({ x: 125, y: 95, width: 240, height: 180 });
    } finally {
      view.unmount();
    }
  });

  test("all 8 compass resize handles update box, data-resizing, and live shield", async () => {
    const cases: Array<[FloatingResizeEdge, number, number, FloatingBox]> = [
      ["n", 0, -20, { x: 100, y: 60, width: 240, height: 200 }],
      ["s", 0, 25, { x: 100, y: 80, width: 240, height: 205 }],
      ["e", 33, 0, { x: 100, y: 80, width: 273, height: 180 }],
      ["w", -17, 0, { x: 83, y: 80, width: 257, height: 180 }],
      ["ne", 20, -15, { x: 100, y: 65, width: 260, height: 195 }],
      ["nw", -15, -10, { x: 85, y: 70, width: 255, height: 190 }],
      ["se", 30, 40, { x: 100, y: 80, width: 270, height: 220 }],
      ["sw", -20, 30, { x: 80, y: 80, width: 260, height: 210 }],
    ];
    for (const [edge, dx, dy, expected] of cases) {
      const view = mount(
        floatingWindow,
        { defaultBox: DEFAULT_BOX, measure: defaultMeasure() },
        FULL_MARKUP,
      );
      try {
        const handle = view.part("resize-handle", edge)!;
        const shield = view.part("shield")!;
        expect(handle.getAttribute("data-resize-handle")).toBe(edge);
        handle.dispatchEvent(pointerEvent("pointerdown", 200, 200));
        document.dispatchEvent(pointerEvent("pointermove", 200 + dx, 200 + dy));
        await view.settle();
        expect(view.root.getAttribute("data-resizing")).toBe(edge);
        expect(shield.hasAttribute("data-active")).toBe(true);
        document.dispatchEvent(pointerEvent("pointerup", 200 + dx, 200 + dy));
        await view.settle();
        expect(view.state.box).toEqual(expected);
        expect(view.root.hasAttribute("data-resizing")).toBe(false);
        expect(shield.hasAttribute("data-active")).toBe(false);
      } finally {
        view.unmount();
      }
    }
  });
});

describe("floatingWindow bounds, 0x0 protection, keyboard, maximize, and Escape", () => {
  test("enforces min, max, margin, and custom bounds clamping", () => {
    const view = mount(
      floatingWindow,
      {
        defaultBox: DEFAULT_BOX,
        bounds: () => ({ left: 20, top: 10, right: 500, bottom: 400 }),
        margin: 10,
        min: { width: 150, height: 100 },
        max: { width: 320, height: 260 },
        measure: defaultMeasure(),
      },
      FULL_MARKUP,
    );
    try {
      view.api.moveBy(-500, -500);
      expect(view.state.box).toEqual({ x: 30, y: 20, width: 240, height: 180 });
      view.api.moveBy(900, 900);
      expect(view.state.box).toEqual({ x: 250, y: 210, width: 240, height: 180 });
      view.api.moveBy(-200, -150);
      view.api.resizeBy("se", 400, 400);
      expect(view.state.box).toEqual({ x: 50, y: 60, width: 320, height: 260 });
      view.api.resizeBy("se", -400, -400);
      expect(view.state.box).toEqual({ x: 50, y: 60, width: 150, height: 100 });
    } finally {
      view.unmount();
    }
  });

  test("0x0 hidden container preserves intent and shrinking clamps render without committing", () => {
    const spy = spyResizeObserver();
    let bounds = { left: 0, top: 0, right: 800, bottom: 600 };
    const self = { left: 600, top: 450, right: 760, bottom: 550 };
    const onBoxChange = vi.fn();
    const view = mount(
      floatingWindow,
      {
        defaultBox: { x: 600, y: 450, width: 160, height: 100 },
        measure: () => ({ bounds, self }),
        onBoxChange,
      },
      FULL_MARKUP,
    );
    try {
      bounds = { left: 0, top: 0, right: 500, bottom: 400 };
      spy.trigger();
      expect(view.state.box).toEqual({ x: 600, y: 450, width: 160, height: 100 });
      expect(view.root.style.left).toBe("340px");
      expect(view.root.style.top).toBe("300px");

      bounds = { left: 0, top: 0, right: 0, bottom: 0 };
      spy.trigger();
      expect(view.state.box).toEqual({ x: 600, y: 450, width: 160, height: 100 });
      expect(view.root.style.left).toBe("340px");

      bounds = { left: 0, top: 0, right: 800, bottom: 600 };
      spy.trigger();
      expect(view.root.style.left).toBe("600px");
      expect(onBoxChange).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      spy.restore();
    }
  });

  test("Arrow/Shift+Arrow move and resize with keyStep/keyLargeStep and Home resets to null", async () => {
    const onBoxChange = vi.fn();
    const view = mount(
      floatingWindow,
      {
        defaultBox: DEFAULT_BOX,
        dragFromFrame: true,
        keyStep: 10,
        keyLargeStep: 40,
        measure: defaultMeasure(),
        onBoxChange,
      },
      FULL_MARKUP,
    );
    try {
      view.root.focus();
      await view.keys("ArrowRight", "ArrowDown");
      expect(view.state.box).toEqual({ x: 110, y: 90, width: 240, height: 180 });
      expect(onBoxChange.mock.calls.at(-1)?.[1]).toMatchObject({ reason: "resize-key" });

      await view.keys("Shift+ArrowLeft", "Shift+ArrowUp");
      expect(view.state.box).toEqual({ x: 70, y: 50, width: 240, height: 180 });

      view.part("resize-handle", "se")!.focus();
      await view.keys("ArrowRight", "Shift+ArrowDown");
      expect(view.state.box).toEqual({ x: 70, y: 50, width: 250, height: 220 });

      view.root.focus();
      await view.keys("Home");
      expect(view.state.box).toBeNull();
      expect(view.root.style.left).toBe("");
      expect(onBoxChange.mock.calls.at(-1)?.[1]).toMatchObject({
        reason: "move-key",
        source: "keyboard",
      });
    } finally {
      view.unmount();
    }
  });

  test("maximize toggle, resizable subset, and Escape mid-drag cancellation", async () => {
    const onBoxChange = vi.fn();
    const parentEscape = vi.fn();
    const view = mount(
      floatingWindow,
      { defaultBox: DEFAULT_BOX, resizable: ["se"], measure: defaultMeasure(), onBoxChange },
      FULL_MARKUP,
    );
    const parentListener = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) parentEscape();
    };
    document.body.addEventListener("keydown", parentListener);
    try {
      expect(view.part("resize-handle", "se")?.isConnected).toBe(true);
      expect(view.part("resize-handle", "nw")?.isConnected).toBe(false);
      expect(view.api.resizeBy("nw", -10, -10)).toBe(false);

      const titlebar = view.part("titlebar")!;
      titlebar.dispatchEvent(pointerEvent("pointerdown", 120, 90));
      document.dispatchEvent(pointerEvent("pointermove", 200, 160));
      await view.settle();
      expect(view.part("shield")!.hasAttribute("data-active")).toBe(true);

      view.root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await view.settle();
      expect(view.state.draft).toBeNull();
      expect(view.part("shield")!.hasAttribute("data-active")).toBe(false);
      expect(onBoxChange).not.toHaveBeenCalled();
      expect(parentEscape).not.toHaveBeenCalled();

      await view.click(view.part("maximize-trigger")!);
      expect(view.state.maximized).toBe(true);
      expect(view.root.hasAttribute("data-maximized")).toBe(true);
      expect(view.part("resize-handle", "se")?.isConnected).toBe(false);
      expect(view.api.moveBy(20, 20)).toBe(false);

      titlebar.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      await view.settle();
      expect(view.state.maximized).toBe(false);
      expect(view.root.style.left).toBe("100px");
    } finally {
      document.body.removeEventListener("keydown", parentListener);
      view.unmount();
    }
  });
});

describe("floatingWindow server, direction, move-handle, and disabled", () => {
  test("checkServer passes without browser globals or option reads", () => {
    const html = checkServer(
      floatingWindow,
      { defaultBox: { x: 40, y: 30, width: 300, height: 200 }, dragFromFrame: true },
      FULL_MARKUP,
    );
    expect(html).toContain('data-slot="floating-window"');
    expect(html).toContain('data-slot="floating-window-resize-handle"');
    expect(html).toContain("left:40px");
  });

  test("physical 2D coordinates keep ArrowLeft west and ArrowRight east under RTL", async () => {
    // checkDirection asserts logical RTL reversal, which does not apply to physical left/top coordinates.
    const opts = {
      defaultBox: { x: 200, y: 100, width: 200, height: 150 },
      dragFromFrame: true,
      measure: defaultMeasure(),
    };
    await expect(
      checkDirection(floatingWindow, opts, `<root aria-label="Panel"></root>`),
    ).rejects.toThrow(/rtl|direction|arrow/i);

    document.documentElement.dir = "rtl";
    const view = mount(floatingWindow, opts, `<root aria-label="Panel"></root>`);
    try {
      view.root.focus();
      await view.keys("ArrowLeft");
      expect(view.state.box?.x).toBe(190);
      await view.keys("ArrowRight");
      expect(view.state.box?.x).toBe(200);
    } finally {
      view.unmount();
      document.documentElement.dir = "";
    }
  });

  test("move-handle from default placement, non-zero parent offset, maximizable=false, and disabled", async () => {
    const view = mount(
      floatingWindow,
      {
        defaultBox: null,
        maximizable: false,
        measure: () => ({
          bounds: { left: 200, top: 100, right: 1000, bottom: 700 },
          self: { left: 250, top: 140, right: 450, bottom: 290 },
        }),
      },
      FULL_MARKUP,
    );
    try {
      view.part("move-handle")!.focus();
      await view.keys("ArrowRight", "Shift+ArrowDown");
      expect(view.state.box).toEqual({ x: 60, y: 80, width: 200, height: 150 });
      await view.click(view.part("maximize-trigger")!);
      expect(view.state.maximized).toBe(false);
    } finally {
      view.unmount();
    }

    const disabledView = mount(
      floatingWindow,
      { defaultBox: DEFAULT_BOX, dragFromFrame: true, disabled: true, measure: defaultMeasure() },
      FULL_MARKUP,
    );
    try {
      expect(disabledView.root.hasAttribute("data-disabled")).toBe(true);
      expect(disabledView.root.getAttribute("tabindex")).toBeNull();
      expect(disabledView.api.moveBy(20, 20)).toBe(false);
      expect(disabledView.api.resizeBy("se", 20, 20)).toBe(false);
      expect(disabledView.api.setMaximized(true)).toBe(false);
      expect(disabledView.api.reset()).toBe(false);
    } finally {
      disabledView.unmount();
    }
  });
});

describe("FloatingOverlay React wrapper & agent readiness", () => {
  const agent = createAgent();

  test("FloatingOverlay preserves props, style, keyboard steps, Home reset, and 0x0 protection", () => {
    const onActivate = vi.fn();
    const onKeyDown = vi.fn();
    const spy = spyResizeObserver();
    function Harness() {
      const [position, setPosition] = useState<OverlayPosition | undefined>({ x: 50, y: 40 });
      return (
        <div
          data-testid="parent"
          ref={(el) => {
            if (el) el.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
          }}
        >
          <FloatingOverlay
            as="aside"
            className="custom-overlay"
            label="inspector"
            position={position}
            onPosition={setPosition}
            style={{ zIndex: 7 }}
            onActivate={onActivate}
            onKeyDown={onKeyDown}
          >
            <div data-floating-overlay-content>Body</div>
          </FloatingOverlay>
        </div>
      );
    }
    try {
      render(<Harness />);
      const el = screen.getByLabelText("Move inspector");
      expect(el.tagName).toBe("ASIDE");
      expect(el.className).toContain("custom-overlay");
      expect(el.className).toContain("floating-overlay");
      expect(el.getAttribute("aria-description")).toContain("Home resets position.");
      expect(el.style.zIndex).toBe("7");
      expect(el.style.left).toBe("50px");
      expect(el.style.width).toBe("");

      el.getBoundingClientRect = () => new DOMRect(50, 40, 200, 120);
      spy.trigger();
      fireEvent.focus(el);
      expect(onActivate).toHaveBeenCalled();

      fireEvent.keyDown(el, { key: "ArrowRight" });
      expect(el.style.left).toBe("60px");
      fireEvent.keyDown(el, { key: "ArrowDown", shiftKey: true });
      expect(el.style.top).toBe("80px");
      fireEvent.keyDown(el, { key: "Escape" });
      expect(onKeyDown).toHaveBeenCalledTimes(1);

      fireEvent.keyDown(el, { key: "Home" });
      expect(el.style.left).toBe("");
      expect(el.style.zIndex).toBe("7");

      screen.getByTestId("parent").getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
      spy.trigger();
      expect(el.style.left).toBe("");
    } finally {
      spy.restore();
    }
  });

  test("FloatingOverlay pointer-drags to onPosition and ignores drags inside an open Select popup", async () => {
    const onPosition = vi.fn();
    const spy = spyResizeObserver();
    try {
      render(
        <div
          data-testid="parent"
          ref={(el) => {
            if (el) el.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
          }}
        >
          <FloatingOverlay
            className="toolbar-overlay"
            label="toolbar"
            position={{ x: 40, y: 30 }}
            onPosition={onPosition}
          >
            <Select items={["Fit", "Mobile"]} defaultValue="Fit">
              <SelectTrigger aria-label="Viewport mode">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="Fit">Fit</SelectItem>
                <SelectItem value="Mobile">Mobile</SelectItem>
              </SelectContent>
            </Select>
          </FloatingOverlay>
        </div>,
      );

      const overlay = screen.getByLabelText("Move toolbar");
      overlay.getBoundingClientRect = () => new DOMRect(40, 30, 220, 44);
      spy.trigger();

      // Open Select inside the overlay and drag on an option: must never drag the toolbar.
      fireEvent.click(screen.getByRole("combobox", { name: "Viewport mode" }));
      await act(settle);
      const option = screen.getByRole("option", { name: "Mobile" });
      option.dispatchEvent(pointerEvent("pointerdown", 60, 90));
      document.dispatchEvent(pointerEvent("pointermove", 120, 140));
      document.dispatchEvent(pointerEvent("pointerup", 120, 140));
      expect(onPosition).not.toHaveBeenCalled();

      // Dismiss Select, then pointer-drag on the overlay frame itself.
      fireEvent.keyDown(document.activeElement ?? overlay, { key: "Escape" });
      await act(settle);
      overlay.dispatchEvent(pointerEvent("pointerdown", 50, 40));
      document.dispatchEvent(pointerEvent("pointermove", 110, 90));
      document.dispatchEvent(pointerEvent("pointerup", 110, 90));
      expect(onPosition).toHaveBeenLastCalledWith({ x: 100, y: 80 });
    } finally {
      spy.restore();
    }
  });

  test("an agent discovers FloatingWindow and invokes moveBy, resizeBy, setMaximized, and reset", async () => {
    function DemoWindow() {
      const [box, setBox] = useState<FloatingBox | null>({
        x: 100,
        y: 80,
        width: 300,
        height: 200,
      });
      const [maximized, setMaximized] = useState(false);
      return (
        <FloatingWindow
          aria-label="Details window"
          label="Details window"
          box={box}
          onBoxChange={setBox}
          maximized={maximized}
          onMaximizedChange={setMaximized}
          measure={defaultMeasure()}
        >
          <FloatingWindowTitlebar>Details</FloatingWindowTitlebar>
          <FloatingWindowMoveHandle aria-label="Move details window">Move</FloatingWindowMoveHandle>
          <FloatingWindowMaximizeTrigger aria-label="Maximize details window">
            Maximize
          </FloatingWindowMaximizeTrigger>
          <FloatingWindowContent>Content</FloatingWindowContent>
          <FloatingWindowShield />
          <FloatingWindowResizeHandle edge="se" aria-label="Resize details window" />
        </FloatingWindow>
      );
    }

    render(<DemoWindow />);
    await act(settle);
    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }
    const entry = components.find((item) => item.label === "Details window");
    expect(entry?.actions).toEqual(
      expect.arrayContaining(["moveBy", "resizeBy", "reset", "setMaximized"]),
    );

    const winEl = screen.getByLabelText("Details window");
    const run = async (action: string, args: unknown[]) =>
      agent.act({ steps: [{ ref: "Details window", action, args }] });

    expect((await run("moveBy", [25, 15])).ok).toBe(true);
    expect(winEl.style.left).toBe("125px");
    expect(winEl.style.top).toBe("95px");

    expect((await run("resizeBy", ["se", 40, 30])).ok).toBe(true);
    expect(winEl.style.width).toBe("340px");
    expect(winEl.style.height).toBe("230px");

    expect((await run("setMaximized", [true])).ok).toBe(true);
    expect(winEl.hasAttribute("data-maximized")).toBe(true);

    expect((await run("setMaximized", [false])).ok).toBe(true);
    expect((await run("reset", [])).ok).toBe(true);
    expect(winEl.style.left).toBe("");
  });
});
