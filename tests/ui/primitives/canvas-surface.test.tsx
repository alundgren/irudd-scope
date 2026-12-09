import { act, render, screen } from "@testing-library/react";
import { definePrimitive } from "@ui-sdk/core";
import { checkServer, mount, settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useRef } from "react";
import { describe, expect, test, vi } from "vite-plus/test";
import {
  boundsOf,
  cameraToViewport,
  canvasSurface,
  canvasSurfaceLive,
  canvasSurfaceOptionSchema,
  canvasSurfaceSlots,
  canvasSurfaceState,
  canvasSurfaceSync,
  createCanvasSurface,
  FIT_PADDING,
  MAX_ZOOM,
  MIN_ZOOM,
  viewportToCamera,
  type Bounds,
  type CanvasCamera,
  type CanvasSurfaceOptions,
  type CanvasSurfaceState,
} from "../../../apps/desktop/src/renderer/primitives/canvas-surface.ts";
import {
  CanvasSurface,
  CanvasSurfaceFit,
  CanvasSurfaceGrid,
  CanvasSurfaceShield,
  CanvasSurfaceWorld,
  CanvasSurfaceZoomIn,
  CanvasSurfaceZoomLevel,
  CanvasSurfaceZoomOut,
  useCanvasSurfaceController,
} from "../../../apps/desktop/src/renderer/primitives/canvas-surface-react.tsx";

const FULL_MARKUP = `<root aria-label="Board"><grid></grid><world><button type="button" id="child">Card</button></world><shield></shield><zoom-out aria-label="Zoom out">-</zoom-out><zoom-level aria-label="Reset zoom">100%</zoom-level><zoom-in aria-label="Zoom in">+</zoom-in><fit aria-label="Fit view">Fit</fit></root>`;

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

function setBox(el: Element, left: number, top: number, width: number, height: number) {
  el.getBoundingClientRect = () => new DOMRect(left, top, width, height);
}

function pointerEvent(
  type: string,
  clientX = 0,
  clientY = 0,
  options?: { button?: number; buttons?: number },
): PointerEvent {
  const Ctor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: options?.button ?? 0,
    buttons: options?.buttons ?? 1,
    clientX,
    clientY,
  }) as PointerEvent;
  return Object.defineProperties(event, {
    pointerId: { configurable: true, value: 1 },
    pointerType: { configurable: true, value: "mouse" },
    isPrimary: { configurable: true, value: true },
  });
}

describe("coordinate conversion and bounds helpers", () => {
  test("cameraToViewport and viewportToCamera round-trip default and arbitrary cameras", () => {
    expect(cameraToViewport({ x: -80, y: -80, zoom: 1 })).toEqual({ x: 80, y: 80, zoom: 1 });
    expect(viewportToCamera({ x: 80, y: 80, zoom: 1 })).toEqual({ x: -80, y: -80, zoom: 1 });
    expect(cameraToViewport({ x: 0, y: 0, zoom: 1 })).toEqual({ x: 0, y: 0, zoom: 1 });
    expect(viewportToCamera({ x: 0, y: 0, zoom: 1 })).toEqual({ x: 0, y: 0, zoom: 1 });

    const samples: CanvasCamera[] = [
      { x: 0, y: 0, zoom: MIN_ZOOM },
      { x: 120, y: -45, zoom: 0.25 },
      { x: -340.5, y: 912.25, zoom: 0.75 },
      { x: 500, y: 250, zoom: 1.5 },
      { x: -12.34, y: -56.78, zoom: 2.3 },
      { x: 1024, y: -768, zoom: MAX_ZOOM },
    ];
    for (const camera of samples) {
      const vp = cameraToViewport(camera);
      const back = viewportToCamera(vp);
      expect(back.x).toBeCloseTo(camera.x, 9);
      expect(back.y).toBeCloseTo(camera.y, 9);
      expect(back.zoom).toBeCloseTo(camera.zoom, 9);

      const worldX = 315;
      const worldY = -140;
      const camScreenX = (worldX - camera.x) * camera.zoom;
      const camScreenY = (worldY - camera.y) * camera.zoom;
      const vpScreenX = vp.x + worldX * vp.zoom;
      const vpScreenY = vp.y + worldY * vp.zoom;
      expect(vpScreenX).toBeCloseTo(camScreenX, 9);
      expect(vpScreenY).toBeCloseTo(camScreenY, 9);
    }
  });

  test("boundsOf computes tight union bounds or undefined when empty", () => {
    expect(boundsOf([])).toBeUndefined();
    const frames: Bounds[] = [
      { x: -40, y: 20, w: 100, h: 80 },
      { x: 200, y: -50, w: 150, h: 300 },
    ];
    expect(boundsOf(frames)).toEqual({ x: -40, y: -50, w: 390, h: 300 });
  });
});

describe("canvasSurface wheel and keyboard gestures", () => {
  test("plain wheel pans, Shift+wheel pans sideways, and Ctrl/Cmd+wheel zooms at pointer", () => {
    const view = mount(canvasSurface, { defaultViewport: { x: 80, y: 60, zoom: 1 } }, FULL_MARKUP);
    try {
      setBox(view.root, 100, 50, 800, 600);

      const panEvent = new WheelEvent("wheel", {
        deltaX: 30,
        deltaY: 45,
        bubbles: true,
        cancelable: true,
      });
      view.root.dispatchEvent(panEvent);
      expect(panEvent.defaultPrevented).toBe(true);
      expect(view.state.viewport).toEqual({ x: 50, y: 15, zoom: 1 });
      expect(view.state.resting).toBe(false);

      const sidewaysEvent = new WheelEvent("wheel", {
        deltaX: 0,
        deltaY: 40,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      view.root.dispatchEvent(sidewaysEvent);
      expect(sidewaysEvent.defaultPrevented).toBe(true);
      expect(view.state.viewport).toEqual({ x: 10, y: 15, zoom: 1 });

      const anchorClientX = 340;
      const anchorClientY = 230;
      const beforeCanvas = view.api.viewport.toCanvas(anchorClientX, anchorClientY);
      const zoomEvent = new WheelEvent("wheel", {
        deltaY: -100,
        ctrlKey: true,
        clientX: anchorClientX,
        clientY: anchorClientY,
        bubbles: true,
        cancelable: true,
      });
      view.root.dispatchEvent(zoomEvent);
      expect(zoomEvent.defaultPrevented).toBe(true);
      expect(view.state.viewport.zoom).toBeCloseTo(Math.exp(0.5), 5);
      const afterCanvas = view.api.viewport.toCanvas(anchorClientX, anchorClientY);
      expect(afterCanvas.x).toBeCloseTo(beforeCanvas.x, 4);
      expect(afterCanvas.y).toBeCloseTo(beforeCanvas.y, 4);
    } finally {
      view.unmount();
    }
  });

  test("plainWheel='passthrough' does not call preventDefault on plain wheel while Ctrl+wheel still zooms", () => {
    const view = mount(
      canvasSurface,
      { plainWheel: "passthrough", defaultViewport: { x: 0, y: 0, zoom: 1 } },
      FULL_MARKUP,
    );
    try {
      setBox(view.root, 0, 0, 800, 600);
      const plain = new WheelEvent("wheel", {
        deltaY: 120,
        bubbles: true,
        cancelable: true,
      });
      view.root.dispatchEvent(plain);
      expect(plain.defaultPrevented).toBe(false);
      expect(view.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });

      const pinch = new WheelEvent("wheel", {
        deltaY: -100,
        metaKey: true,
        clientX: 400,
        clientY: 300,
        bubbles: true,
        cancelable: true,
      });
      view.root.dispatchEvent(pinch);
      expect(pinch.defaultPrevented).toBe(true);
      expect(view.state.viewport.zoom).toBeGreaterThan(1);
    } finally {
      view.unmount();
    }
  });

  test("Ctrl/Cmd + +/-/0 shortcuts respect zoomSteps, typing targets, and active flag", () => {
    const steps = [0.5, 0.75, 1, 1.5, 2] as const;
    const view = mount(
      canvasSurface,
      {
        defaultViewport: { x: 0, y: 0, zoom: 1 },
        zoomSteps: steps,
        rest: () => "identity",
      },
      `<root aria-label="Prototype"><world><input id="field" /></world></root>`,
    );
    try {
      setBox(view.root, 0, 0, 800, 600);

      const zoomIn = new KeyboardEvent("keydown", {
        key: "=",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(zoomIn);
      expect(zoomIn.defaultPrevented).toBe(true);
      expect(view.state.viewport.zoom).toBe(1.5);
      expect(view.state.zoomPercent).toBe(150);

      const zoomOut = new KeyboardEvent("keydown", {
        key: "-",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(zoomOut);
      expect(zoomOut.defaultPrevented).toBe(true);
      expect(view.state.viewport.zoom).toBe(1);

      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "+", ctrlKey: true, bubbles: true, cancelable: true }),
      );
      expect(view.state.viewport.zoom).toBe(1.5);

      const input = view.root.querySelector<HTMLInputElement>("#field")!;
      const typingKey = new KeyboardEvent("keydown", {
        key: "0",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(typingKey);
      expect(typingKey.defaultPrevented).toBe(false);
      expect(view.state.viewport.zoom).toBe(1.5);

      const resetKey = new KeyboardEvent("keydown", {
        key: "0",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(resetKey);
      expect(resetKey.defaultPrevented).toBe(true);
      expect(view.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
      expect(view.state.resting).toBe(true);
    } finally {
      view.unmount();
    }

    const inactive = mount(
      canvasSurface,
      { active: false, defaultViewport: { x: 0, y: 0, zoom: 1 } },
      FULL_MARKUP,
    );
    try {
      setBox(inactive.root, 0, 0, 800, 600);
      const shortcut = new KeyboardEvent("keydown", {
        key: "=",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(shortcut);
      expect(shortcut.defaultPrevented).toBe(false);
      expect(inactive.state.viewport.zoom).toBe(1);
    } finally {
      inactive.unmount();
    }
  });
});

describe("canvasSurface locked Fit mode, rest resize, and coarse culling", () => {
  test("locked mode rejects pan at 100% and accepts zoom changes via onUnlock", () => {
    const onUnlock = vi.fn();
    const view = mount(
      canvasSurface,
      {
        locked: true,
        onUnlock,
        defaultViewport: { x: 0, y: 0, zoom: 1 },
      },
      FULL_MARKUP,
    );
    try {
      setBox(view.root, 0, 0, 800, 600);

      expect(view.api.panBy(60, -40)).toBe(false);
      expect(view.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
      expect(onUnlock).not.toHaveBeenCalled();

      view.root.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true }),
      );
      expect(view.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
      expect(onUnlock).not.toHaveBeenCalled();

      expect(view.api.zoomStep(1)).toBe(true);
      expect(view.state.viewport.zoom).toBeCloseTo(1.25, 5);
      expect(onUnlock).toHaveBeenCalledTimes(1);
      expect(onUnlock.mock.calls[0]?.[0]?.zoom).toBeCloseTo(1.25, 5);
    } finally {
      view.unmount();
    }
  });

  test("rest re-fits on surface resize until a user gesture occurs, then resumes on rest()", () => {
    const spy = spyResizeObserver();
    let width = 800;
    let height = 600;
    const targetRect = { left: 0, top: 0, right: 1280, bottom: 800 };
    const view = mount(canvasSurface, { rest: () => targetRect }, FULL_MARKUP);
    try {
      view.root.getBoundingClientRect = () => new DOMRect(0, 0, width, height);
      spy.trigger();

      const expectedZoom1 = Math.min(
        1,
        (800 - FIT_PADDING * 2) / 1280,
        (600 - FIT_PADDING * 2) / 800,
      );
      expect(view.state.resting).toBe(true);
      expect(view.state.viewport.zoom).toBeCloseTo(expectedZoom1, 4);

      width = 1000;
      height = 700;
      spy.trigger();
      const expectedZoom2 = Math.min(
        1,
        (1000 - FIT_PADDING * 2) / 1280,
        (700 - FIT_PADDING * 2) / 800,
      );
      expect(view.state.resting).toBe(true);
      expect(view.state.viewport.zoom).toBeCloseTo(expectedZoom2, 4);

      width = 0;
      height = 0;
      spy.trigger();
      expect(view.state.size).toEqual({ width: 1000, height: 700 });
      expect(view.state.viewport.zoom).toBeCloseTo(expectedZoom2, 4);

      width = 1000;
      height = 700;
      expect(view.api.zoomStep(1)).toBe(true);
      expect(view.state.resting).toBe(false);
      const userZoom = view.state.viewport.zoom;

      width = 600;
      height = 500;
      spy.trigger();
      expect(view.state.viewport.zoom).toBeCloseTo(userZoom, 5);

      expect(view.api.rest()).toBe(true);
      const expectedZoom3 = Math.min(
        1,
        (600 - FIT_PADDING * 2) / 1280,
        (500 - FIT_PADDING * 2) / 800,
      );
      expect(view.state.resting).toBe(true);
      expect(view.state.viewport.zoom).toBeCloseTo(expectedZoom3, 4);
    } finally {
      view.unmount();
      spy.restore();
    }
  });

  test("grid CSS variables and world transform update live while cull only updates past coarse margin", () => {
    const spy = spyResizeObserver();
    const view = mount(canvasSurface, { defaultViewport: { x: 0, y: 0, zoom: 1 } }, FULL_MARKUP);
    try {
      setBox(view.root, 0, 0, 800, 600);
      spy.trigger();
      const initialCull = view.state.cull;
      const grid = view.part("grid")!;
      const world = view.part("world")!;

      view.api.panBy(-20, -15);
      expect(grid.style.getPropertyValue("--canvas-x")).toBe("-20px");
      expect(grid.style.getPropertyValue("--canvas-y")).toBe("-15px");
      expect(grid.style.getPropertyValue("--canvas-zoom")).toBe("1");
      expect(world.getAttribute("style")).toContain("translate(-20px, -15px)");
      expect(view.state.cull).toBe(initialCull);

      expect(view.api.panBy(-300, 0)).toBe(true);
      expect(view.state.viewport).toEqual({ x: -320, y: -15, zoom: 1 });
      expect(view.state.cull).not.toBe(initialCull);
      expect(view.state.cull.left).toBeLessThan(320);
      expect(view.state.cull.right).toBeGreaterThan(320 + 800);
    } finally {
      view.unmount();
      spy.restore();
    }
  });
});

describe("canvasSurface iframe bridge, armed shield, and controls", () => {
  test("bridge.arm raises live shield, capture-phase pointerdown pans without reaching child, and disarms on end/blur/visibility/release", async () => {
    const view = mount(canvasSurface, { defaultViewport: { x: 0, y: 0, zoom: 1 } }, FULL_MARKUP);
    try {
      setBox(view.root, 0, 0, 800, 600);
      const shield = view.part("shield")!;
      const child = view.root.querySelector("#child")!;
      const childPointerDown = vi.fn();
      child.addEventListener("pointerdown", childPointerDown);

      expect(shield.hasAttribute("data-active")).toBe(false);
      expect(view.root.hasAttribute("data-armed")).toBe(false);

      expect(view.api.bridge.arm(true)).toBe(true);
      expect(view.root.hasAttribute("data-armed")).toBe(true);
      expect(shield.hasAttribute("data-active")).toBe(true);

      child.dispatchEvent(pointerEvent("pointerdown", 200, 200));
      view.root.dispatchEvent(pointerEvent("pointermove", 265, 240));
      await view.settle();
      expect(childPointerDown).not.toHaveBeenCalled();
      expect(view.state.viewport.x).toBeCloseTo(65, 4);
      expect(view.state.viewport.y).toBeCloseTo(40, 4);

      view.root.dispatchEvent(pointerEvent("pointerup", 265, 240, { buttons: 0 }));
      await view.settle();
      expect(view.state.armed).toBe(false);
      expect(shield.hasAttribute("data-active")).toBe(false);
      expect(view.root.hasAttribute("data-armed")).toBe(false);

      view.api.bridge.arm(true);
      expect(shield.hasAttribute("data-active")).toBe(true);
      window.dispatchEvent(new Event("blur"));
      expect(view.state.armed).toBe(false);
      expect(shield.hasAttribute("data-active")).toBe(false);

      view.api.bridge.arm(true);
      expect(shield.hasAttribute("data-active")).toBe(true);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(view.state.armed).toBe(false);
      expect(shield.hasAttribute("data-active")).toBe(false);

      view.api.bridge.arm(true);
      expect(shield.hasAttribute("data-active")).toBe(true);
      view.api.bridge.release();
      expect(view.state.armed).toBe(false);
      expect(shield.hasAttribute("data-active")).toBe(false);

      const before = { ...view.state.viewport };
      expect(view.api.bridge.zoomAt(Number.NaN)).toBe(false);
      expect(view.api.bridge.zoomAt(Number.POSITIVE_INFINITY)).toBe(false);
      expect(view.api.bridge.zoomAt(-2)).toBe(false);
      expect(view.api.bridge.zoomAt(1.5, { x: Number.NaN, y: 100 })).toBe(false);
      expect(view.api.bridge.panBy(Number.NaN, 10)).toBe(false);
      expect(view.api.bridge.panBy(10, Number.NEGATIVE_INFINITY)).toBe(false);
      expect(view.api.bridge.zoomStep(0 as unknown as 1)).toBe(false);
      expect(view.state.viewport).toEqual(before);

      expect(view.api.bridge.panBy(-25, 10)).toBe(true);
      expect(view.state.viewport.x).toBeCloseTo(before.x - 25, 4);
      expect(view.state.viewport.y).toBeCloseTo(before.y + 10, 4);
      expect(view.api.bridge.zoomAt(2, { x: 400, y: 300 })).toBe(true);
      expect(view.state.viewport.zoom).toBeCloseTo(2, 4);
    } finally {
      view.unmount();
    }
  });

  test("zoom-in, zoom-out, zoom-level, and fit slots drive zoom and aria-disabled state", async () => {
    const view = mount(
      canvasSurface,
      {
        defaultViewport: { x: 0, y: 0, zoom: 1 },
        minZoom: 0.5,
        maxZoom: 1.5,
        zoomSteps: [0.5, 1, 1.5],
        rest: () => "identity",
      },
      FULL_MARKUP,
    );
    try {
      setBox(view.root, 0, 0, 800, 600);
      const zoomIn = view.part("zoom-in")!;
      const zoomOut = view.part("zoom-out")!;
      const zoomLevel = view.part("zoom-level")!;
      const fitBtn = view.part("fit")!;

      expect(zoomLevel.getAttribute("aria-disabled")).toBe("true");
      expect(zoomIn.getAttribute("aria-disabled")).toBeNull();
      expect(zoomOut.getAttribute("aria-disabled")).toBeNull();

      await view.click(zoomIn);
      expect(view.state.viewport.zoom).toBe(1.5);
      expect(view.state.zoomPercent).toBe(150);
      expect(zoomIn.getAttribute("aria-disabled")).toBe("true");
      expect(zoomLevel.getAttribute("aria-disabled")).toBeNull();

      await view.click(zoomLevel);
      expect(view.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
      expect(view.state.resting).toBe(true);
      expect(zoomLevel.getAttribute("aria-disabled")).toBe("true");

      await view.click(zoomOut);
      expect(view.state.viewport.zoom).toBe(0.5);
      expect(zoomOut.getAttribute("aria-disabled")).toBe("true");

      await view.click(fitBtn);
      expect(view.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
      expect(view.state.resting).toBe(true);
    } finally {
      view.unmount();
    }
  });

  test("createCanvasSurface and canvasSurfaceSlots compose into a custom primitive", () => {
    const board = definePrimitive({
      name: "demo-board",
      options: { ...canvasSurfaceOptionSchema, title: "string" },
      controlled: ["viewport"],
      live: [...canvasSurfaceLive],
      state: (
        options: CanvasSurfaceOptions & { title?: string },
      ): CanvasSurfaceState & { title: string } => ({
        ...canvasSurfaceState(options),
        title: options.title ?? "Untitled",
      }),
      sync: (options) => ({
        ...canvasSurfaceSync(options),
        ...(options.title !== undefined ? { title: options.title } : {}),
      }),
      api: (context) => ({
        ...createCanvasSurface(context),
        title: () => context.store.get().title,
      }),
      slots: (slot) => ({
        ...canvasSurfaceSlots(slot),
        badge: slot({ attrs: (state) => ({ "data-title": state.title }) }),
      }),
      agent: { actions: ["zoomStep", "resetZoom", "fitTo", "rest", "panBy"] },
    });

    const view = mount(
      board,
      { title: "System map", defaultViewport: { x: 10, y: 20, zoom: 1 } },
      `<root aria-label="System map"><grid></grid><world></world><badge></badge></root>`,
    );
    try {
      setBox(view.root, 0, 0, 800, 600);
      expect(view.part("badge")?.getAttribute("data-title")).toBe("System map");
      expect(view.api.panBy(40, -10)).toBe(true);
      expect(view.state.viewport).toEqual({ x: 50, y: 10, zoom: 1 });
    } finally {
      view.unmount();
    }
  });

  test("disabled state blocks interactions, onViewportChange can cancel, and onSurfacePress can prevent empty-space pan", async () => {
    const onSurfacePress = vi.fn((event: PointerEvent) => event.preventDefault());
    const cancelView = mount(
      canvasSurface,
      {
        defaultViewport: { x: 0, y: 0, zoom: 1 },
        onViewportChange: (_vp, details) => {
          if (details.reason === "wheel") details.cancel();
        },
        onSurfacePress,
      },
      FULL_MARKUP,
    );
    try {
      setBox(cancelView.root, 0, 0, 800, 600);
      cancelView.root.dispatchEvent(
        new WheelEvent("wheel", { deltaX: 50, deltaY: 30, bubbles: true, cancelable: true }),
      );
      expect(cancelView.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });

      cancelView.root.dispatchEvent(pointerEvent("pointerdown", 100, 100));
      cancelView.root.dispatchEvent(pointerEvent("pointermove", 180, 160));
      cancelView.root.dispatchEvent(pointerEvent("pointerup", 180, 160, { buttons: 0 }));
      expect(onSurfacePress).toHaveBeenCalledTimes(1);
      expect(cancelView.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
    } finally {
      cancelView.unmount();
    }

    const disabledView = mount(
      canvasSurface,
      { disabled: true, defaultViewport: { x: 0, y: 0, zoom: 1 } },
      FULL_MARKUP,
    );
    try {
      setBox(disabledView.root, 0, 0, 800, 600);
      expect(disabledView.root.hasAttribute("data-disabled")).toBe(true);
      expect(disabledView.root.getAttribute("tabindex")).toBeNull();
      expect(disabledView.api.zoomStep(1)).toBe(false);
      expect(disabledView.api.panBy(20, 20)).toBe(false);
      expect(disabledView.api.bridge.arm(true)).toBe(false);
      expect(disabledView.state.armed).toBe(false);

      await disabledView.click(disabledView.part("zoom-in")!);
      expect(disabledView.state.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
    } finally {
      disabledView.unmount();
    }
  });

  test("checkServer renders without browser globals", () => {
    const html = checkServer(
      canvasSurface,
      { defaultViewport: { x: 80, y: 80, zoom: 1 } },
      FULL_MARKUP,
    );
    expect(html).toContain('data-slot="canvas-surface"');
    expect(html).toContain('data-slot="canvas-surface-grid"');
    expect(html).toContain('data-slot="canvas-surface-world"');
    expect(html).toContain('data-slot="canvas-surface-shield"');
    expect(html).toContain('data-slot="canvas-surface-zoom-in"');
    expect(html).toContain('data-slot="canvas-surface-zoom-out"');
    expect(html).toContain('data-slot="canvas-surface-zoom-level"');
    expect(html).toContain('data-slot="canvas-surface-fit"');
  });
});

describe("CanvasSurface React adapter, live render count, and agent readiness", () => {
  const agent = createAgent();

  test("panning stays live without React re-renders and an agent invokes all surface actions", async () => {
    const renders = vi.fn();

    function DemoCanvas() {
      renders();
      const controller = useCanvasSurfaceController();
      const rootRef = useRef<HTMLDivElement | null>(null);
      return (
        <CanvasSurface
          ref={(el) => {
            rootRef.current = el;
            if (el) setBox(el, 0, 0, 800, 600);
          }}
          aria-label="Design canvas"
          controller={controller}
          defaultViewport={{ x: 0, y: 0, zoom: 1 }}
          rest={() => ({ left: 0, top: 0, right: 1000, bottom: 800 })}
        >
          <CanvasSurfaceGrid data-testid="grid" />
          <CanvasSurfaceWorld data-testid="world">
            <div>Card</div>
          </CanvasSurfaceWorld>
          <CanvasSurfaceShield data-testid="shield" />
          <CanvasSurfaceZoomOut aria-label="Zoom out">-</CanvasSurfaceZoomOut>
          <CanvasSurfaceZoomLevel
            aria-label="Reset zoom"
            render={(props, state) => <button {...props}>{state.zoomPercent}%</button>}
          />
          <CanvasSurfaceZoomIn aria-label="Zoom in">+</CanvasSurfaceZoomIn>
          <CanvasSurfaceFit aria-label="Fit canvas">Fit</CanvasSurfaceFit>
        </CanvasSurface>
      );
    }

    render(<DemoCanvas />);
    await act(settle);

    const surface = screen.getByLabelText("Design canvas");
    const world = screen.getByTestId("world");
    const rendersBeforePan = renders.mock.calls.length;

    const initialZoom = screen.getByRole("button", { name: "Reset zoom" }).textContent;
    expect(initialZoom).toBe("63%");

    // First pan transitions resting to false once; later live pans skip React re-renders.
    surface.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 10, deltaY: 5, bubbles: true, cancelable: true }),
    );
    await act(settle);
    const rendersAfterFirstPan = renders.mock.calls.length;

    surface.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 15, deltaY: 10, bubbles: true, cancelable: true }),
    );
    surface.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 20, deltaY: 10, bubbles: true, cancelable: true }),
    );
    await act(settle);
    expect(renders.mock.calls.length).toBe(rendersAfterFirstPan);
    expect(rendersAfterFirstPan).toBeGreaterThanOrEqual(rendersBeforePan);
    expect(world.getAttribute("style")).toContain("translate(40px, 23px)");

    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }
    const entry = components.find((item) => item.label === "Design canvas");
    expect(entry?.actions).toEqual(
      expect.arrayContaining(["zoomStep", "resetZoom", "fitTo", "rest", "panBy"]),
    );

    const run = async (action: string, args: unknown[]) =>
      agent.act({ steps: [{ ref: "Design canvas", action, args }] });

    expect((await run("zoomStep", [1])).ok).toBe(true);
    expect(screen.getByRole("button", { name: "Reset zoom" }).textContent).toBe("79%");

    expect((await run("panBy", [40, -20])).ok).toBe(true);
    expect(world.getAttribute("style")).toContain("scale(0.7875)");

    expect((await run("fitTo", [{ left: 0, top: 0, right: 400, bottom: 300 }])).ok).toBe(true);
    expect(screen.getByRole("button", { name: "Reset zoom" }).textContent).toBe("100%");

    expect((await run("rest", [])).ok).toBe(true);
    expect(screen.getByRole("button", { name: "Reset zoom" }).textContent).toBe("63%");

    expect((await run("zoomStep", [1])).ok).toBe(true);
    expect((await run("resetZoom", [])).ok).toBe(true);
    expect(screen.getByRole("button", { name: "Reset zoom" }).textContent).toBe("63%");
  });
});
