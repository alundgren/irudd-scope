import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { bindDrag, createReorder, createViewport, definePrimitive, live } from "@ui-sdk/core";
import { mount } from "@ui-sdk/core/testing";
import { describe, expect, test } from "vite-plus/test";

const require = createRequire(import.meta.url);

function makePointerEvent(
  type: string,
  init: {
    pointerId?: number;
    pointerType?: string;
    button?: number;
    buttons?: number;
    clientX?: number;
    clientY?: number;
    isPrimary?: boolean;
  } = {},
): PointerEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
  Object.defineProperties(event, {
    pointerId: { value: init.pointerId ?? 1 },
    pointerType: { value: init.pointerType ?? "mouse" },
    button: { value: init.button ?? 0 },
    buttons: { value: init.buttons ?? 1 },
    clientX: { value: init.clientX ?? 0 },
    clientY: { value: init.clientY ?? 0 },
    isPrimary: { value: init.isPrimary ?? true },
    movementX: { value: 0 },
    movementY: { value: 0 },
  });
  return event;
}

function attachCaptureMock(el: HTMLElement, options: { allowRecapture?: boolean } = {}) {
  const active = new Set<number>();
  const seen = new Set<number>();
  Object.defineProperty(el, "setPointerCapture", {
    configurable: true,
    value(id: number) {
      if (seen.has(id) && options.allowRecapture === false) return;
      seen.add(id);
      active.add(id);
    },
  });
  Object.defineProperty(el, "hasPointerCapture", {
    configurable: true,
    value: (id: number) => active.has(id),
  });
  Object.defineProperty(el, "releasePointerCapture", {
    configurable: true,
    value(id: number) {
      active.delete(id);
    },
  });
  return {
    active,
    lose(id: number) {
      active.delete(id);
      el.dispatchEvent(makePointerEvent("lostpointercapture", { pointerId: id }));
    },
  };
}

function withHiddenDocument(run: () => void) {
  const original = Object.getOwnPropertyDescriptor(document, "visibilityState");
  try {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    run();
  } finally {
    if (original) Object.defineProperty(document, "visibilityState", original);
    else Reflect.deleteProperty(document, "visibilityState");
  }
}

describe("@ui-sdk/core pointer-capture patch", () => {
  test("bindDrag cancels on window blur and guards against re-entrant onEnd", () => {
    const el = document.createElement("div");
    document.body.append(el);
    const capture = attachCaptureMock(el, { allowRecapture: false });
    const ends: boolean[] = [];

    try {
      bindDrag(el, makePointerEvent("pointerdown", { pointerId: 7 }), {
        onMove() {
          window.dispatchEvent(new Event("blur"));
        },
        onEnd(_event, canceled) {
          ends.push(canceled);
        },
      });
      expect(capture.active.has(7)).toBe(true);

      document.dispatchEvent(makePointerEvent("pointermove", { pointerId: 7, clientX: 25 }));
      // pointerup flushes pending onMove (which fires blur) before completing: onEnd must run once.
      document.dispatchEvent(makePointerEvent("pointerup", { pointerId: 7, clientX: 25 }));
      expect(ends).toEqual([false]);
      expect(capture.active.has(7)).toBe(false);
    } finally {
      el.remove();
    }
  });

  test("bindDrag cancels on standalone window blur", () => {
    const el = document.createElement("div");
    document.body.append(el);
    const capture = attachCaptureMock(el);
    const ends: boolean[] = [];

    try {
      bindDrag(el, makePointerEvent("pointerdown", { pointerId: 2 }), {
        onMove() {},
        onEnd(_event, canceled) {
          ends.push(canceled);
        },
      });
      expect(capture.active.has(2)).toBe(true);

      window.dispatchEvent(new Event("blur"));
      expect(ends).toEqual([true]);
      expect(capture.active.has(2)).toBe(false);
    } finally {
      el.remove();
    }
  });

  test("bindDrag cancels when document becomes hidden", () => {
    const el = document.createElement("div");
    document.body.append(el);
    const capture = attachCaptureMock(el);
    const ends: boolean[] = [];

    try {
      bindDrag(el, makePointerEvent("pointerdown", { pointerId: 3 }), {
        onMove() {},
        onEnd(_event, canceled) {
          ends.push(canceled);
        },
      });

      withHiddenDocument(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(ends).toEqual([true]);
      expect(capture.active.has(3)).toBe(false);
    } finally {
      el.remove();
    }
  });

  test("bindDrag cancels on lostpointercapture even when recapture would succeed", () => {
    const el = document.createElement("div");
    document.body.append(el);
    const capture = attachCaptureMock(el, { allowRecapture: true });
    const ends: boolean[] = [];

    try {
      bindDrag(el, makePointerEvent("pointerdown", { pointerId: 9 }), {
        onMove() {},
        onEnd(_event, canceled) {
          ends.push(canceled);
        },
      });

      capture.lose(9);
      expect(ends).toEqual([true]);
      expect(capture.active.has(9)).toBe(false);
    } finally {
      el.remove();
    }
  });

  test("bindDrag survives lostpointercapture when element moves and recaptures (createReorder)", () => {
    const list = definePrimitive({
      name: "test-reorder",
      options: { order: "list" },
      state: (options: { order?: string[] }) => ({
        order: options.order ?? ["a", "b", "c"],
        draft: null as null | { key: string; order: string[]; pointer: boolean },
      }),
      api: (context) => ({
        reorder: createReorder(context, {
          slot: "item",
          key: "order",
          draft: "draft",
          set: (order) => {
            context.store.set({ order });
            return true;
          },
        }),
      }),
      slots: (slot) => ({
        root: slot({ attrs: () => ({ role: "list" }) }),
        item: slot<{ value: string }>({
          props: { value: "key" },
          attrs: () => ({ role: "listitem" }),
          on: {
            pointerdown: (event, { api, key }) => api.reorder.pointerdown(event, key),
          },
          bind: (el, part) => part.api.reorder.bind(el, part),
        }),
      }),
    });

    const view = mount(
      list,
      {},
      `<root><item value="a">A</item><item value="b">B</item><item value="c">C</item></root>`,
    );
    try {
      const itemA = view.part("item", "a")!;
      const capture = attachCaptureMock(itemA, { allowRecapture: true });
      itemA.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 4, clientY: 10 }));
      document.dispatchEvent(makePointerEvent("pointermove", { pointerId: 4, clientY: 30 }));
      expect(capture.active.has(4)).toBe(true);

      // Simulate Blink releasing capture when the dragged node is moved in the DOM.
      view.root.append(itemA);
      capture.lose(4);

      expect(capture.active.has(4)).toBe(true);
      expect(view.state.draft).not.toBeNull();

      document.dispatchEvent(makePointerEvent("pointerup", { pointerId: 4, clientY: 30 }));
      expect(view.state.draft).toBeNull();
    } finally {
      view.unmount();
    }
  });

  test("createViewport cleans up data-panning and capture on lostpointercapture, blur, visibilitychange, and buttons=0", () => {
    const surfacePrimitive = definePrimitive({
      name: "test-viewport",
      state: () => ({ viewport: { x: 0, y: 0, zoom: 1 } }),
      live: ["viewport"],
      api: (context) => {
        let surfaceEl: HTMLElement | null = null;
        return {
          setSurface(el: HTMLElement | null) {
            surfaceEl = el;
          },
          viewport: createViewport(context, {
            key: "viewport",
            surface: () => surfaceEl,
          }),
        };
      },
      slots: (slot) => ({
        root: slot({
          bind: (el, { api }) => {
            api.setSurface(el);
            return () => api.setSurface(null);
          },
          on: {
            pointerdown: (event, { api }) => api.viewport.pointerdown(event),
          },
        }),
        world: slot({
          live: live((state, { api }) => ({ style: api.viewport.style(state) })),
        }),
      }),
    });

    const view = mount(surfacePrimitive, {}, `<root><world></world></root>`);
    try {
      const surface = view.root;
      const capture = attachCaptureMock(surface, { allowRecapture: false });

      // 1. lostpointercapture clears data-panning
      surface.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 11, clientX: 10 }));
      surface.dispatchEvent(makePointerEvent("pointermove", { pointerId: 11, clientX: 30 }));
      expect(capture.active.has(11)).toBe(true);
      expect(surface.hasAttribute("data-panning")).toBe(true);
      capture.lose(11);
      expect(surface.hasAttribute("data-panning")).toBe(false);

      // 2. window blur clears data-panning and releases capture
      surface.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 12, clientX: 10 }));
      surface.dispatchEvent(makePointerEvent("pointermove", { pointerId: 12, clientX: 30 }));
      expect(capture.active.has(12)).toBe(true);
      expect(surface.hasAttribute("data-panning")).toBe(true);
      window.dispatchEvent(new Event("blur"));
      expect(surface.hasAttribute("data-panning")).toBe(false);
      expect(capture.active.has(12)).toBe(false);

      // 3. visibilitychange to hidden clears data-panning and releases capture
      surface.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 13, clientX: 10 }));
      surface.dispatchEvent(makePointerEvent("pointermove", { pointerId: 13, clientX: 30 }));
      expect(capture.active.has(13)).toBe(true);
      expect(surface.hasAttribute("data-panning")).toBe(true);
      withHiddenDocument(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(surface.hasAttribute("data-panning")).toBe(false);
      expect(capture.active.has(13)).toBe(false);

      // 4. mouse pointermove with buttons === 0 clears data-panning and releases capture
      surface.dispatchEvent(makePointerEvent("pointerdown", { pointerId: 14, clientX: 10 }));
      surface.dispatchEvent(
        makePointerEvent("pointermove", { pointerId: 14, clientX: 30, buttons: 1 }),
      );
      expect(capture.active.has(14)).toBe(true);
      expect(surface.hasAttribute("data-panning")).toBe(true);
      surface.dispatchEvent(
        makePointerEvent("pointermove", { pointerId: 14, clientX: 35, buttons: 0 }),
      );
      expect(surface.hasAttribute("data-panning")).toBe(false);
      expect(capture.active.has(14)).toBe(false);
    } finally {
      view.unmount();
    }
  });

  test("setPointerCapture sites in @ui-sdk/core/dist stay within the audited allowlist", () => {
    const coreDist = path.join(path.dirname(require.resolve("@ui-sdk/core/package.json")), "dist");
    const matches: string[] = [];
    for (const entry of readdirSync(coreDist, { recursive: true })) {
      if (typeof entry !== "string" || !entry.endsWith(".js")) continue;
      const content = readFileSync(path.join(coreDist, entry), "utf8");
      if (content.includes("setPointerCapture(")) {
        matches.push(entry.replaceAll("\\", "/"));
      }
    }
    matches.sort();
    expect(matches).toEqual([
      "components/carousel/carousel-motion.js",
      "components/image-cropper/image-cropper-api.js",
      "foundation/canvas/viewport.js",
      "foundation/drag-and-drop/pointer.js",
      "foundation/lists/scroll-picker.js",
      "foundation/popups/sheet-pointer.js",
    ]);
  });
});
