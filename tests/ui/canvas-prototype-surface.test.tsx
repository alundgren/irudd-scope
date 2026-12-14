import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { Board, defaultCamera } from "../../apps/desktop/src/plugins/canvas/board.tsx";
import { BoardToolbar } from "../../apps/desktop/src/plugins/canvas/board-toolbar.tsx";
import { CardEditor } from "../../apps/desktop/src/plugins/canvas/card-editor.tsx";
import { PrototypeEditor } from "../../apps/desktop/src/plugins/canvas/cards/prototype/editor.tsx";
import type {
  CanvasSnapshot,
  CardContent,
} from "../../apps/desktop/src/canvas-records/contract.ts";
import { saveCanvasToolbarState } from "../../apps/desktop/src/plugins/canvas/toolbar-state.ts";
import { SettingsContext } from "../../apps/desktop/src/renderer/settings-context.tsx";
import type { SettingsView } from "../../apps/desktop/src/settings.ts";

const agent = createAgent();

function setBox(el: Element, left: number, top: number, width: number, height: number) {
  el.getBoundingClientRect = () => new DOMRect(left, top, width, height);
}

function pointerEvent(
  type: string,
  clientX = 0,
  clientY = 0,
  init: Partial<MouseEventInit> & { pointerId?: number } = {},
): PointerEvent {
  const Ctor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    buttons: init.buttons ?? (type === "pointerup" ? 0 : 1),
    clientX,
    clientY,
    ...init,
  }) as PointerEvent;
  return Object.defineProperties(event, {
    pointerId: { configurable: true, value: init.pointerId ?? 1 },
    pointerType: { configurable: true, value: "mouse" },
    isPrimary: { configurable: true, value: true },
    movementX: { configurable: true, value: 0 },
    movementY: { configurable: true, value: 0 },
  });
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
      el.dispatchEvent(pointerEvent("lostpointercapture", 0, 0, { pointerId: id }));
    },
  };
}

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

function makePrototypeContent(viewport: "fit" | "desktop" | "mobile" = "fit"): CardContent {
  return {
    meta: { type: "meta", defaultScreen: "home", viewport },
    home: { type: "screen", name: "home", title: "Home", order: "a", html: "<h1>Home</h1>" },
    settings: {
      type: "screen",
      name: "settings",
      title: "Settings",
      order: "b",
      html: "<h1>Settings</h1>",
    },
  };
}

function frameChannel(frame: HTMLIFrameElement): string | undefined {
  return /<meta name="scope-channel" content="([^"]+)"/.exec(frame.srcdoc)?.[1];
}

function dispatchFrameMessage(frame: HTMLIFrameElement, data: Record<string, unknown>) {
  const channel = frameChannel(frame);
  const payload = "channel" in data || !channel ? data : { ...data, channel };
  window.dispatchEvent(
    new MessageEvent("message", {
      data: payload,
      source: frame.contentWindow,
    }),
  );
}

function stubScope(overrides: Record<string, unknown> = {}) {
  const saveCanvasChatPanel = vi.fn().mockResolvedValue(undefined);
  const saveCanvasToolbar = vi.fn().mockResolvedValue(undefined);
  let chatPanelListener: ((next: { width: number; hidden: boolean }) => void) | undefined;
  Object.assign(window, {
    scope: {
      platform: "win32",
      canvasIds: vi.fn().mockResolvedValue(["id-1", "id-2"]),
      canvasToolbar: vi.fn().mockResolvedValue({ stowed: false }),
      saveCanvasToolbar,
      canvasChatPanel: vi.fn().mockResolvedValue({ width: 360, hidden: false }),
      saveCanvasChatPanel,
      onCanvasChatPanel: vi.fn((listener: (next: { width: number; hidden: boolean }) => void) => {
        chatPanelListener = listener;
        return () => {
          chatPanelListener = undefined;
        };
      }),
      chatLayout: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    },
  });
  saveCanvasToolbarState({ stowed: false });
  saveCanvasToolbar.mockClear();
  return {
    saveCanvasChatPanel,
    saveCanvasToolbar,
    emitChatPanel: (next: { width: number; hidden: boolean }) => chatPanelListener?.(next),
  };
}

function assertNamedAgentControls() {
  const components = agent
    .snapshot()
    .filter((entry) => !entry.offPage && entry.component !== "more");
  for (const entry of components) {
    expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
  }
  return components;
}

describe("PrototypeEditor with CanvasSurface, camera bridge, and ErrorIndicator Popover", () => {
  let resizeSpy: ReturnType<typeof spyResizeObserver>;

  beforeEach(() => {
    resizeSpy = spyResizeObserver();
    stubScope();
  });

  afterEach(() => {
    resizeSpy.restore();
    vi.restoreAllMocks();
  });

  test("Fit mode stays full-bleed at 100%, zoom-out unlocks and widens, and unified view controls reset/fit", async () => {
    const user = userEvent.setup();
    const onCamera = vi.fn();

    function Host() {
      const [toolsEl, setToolsEl] = useState<HTMLDivElement | null>(null);
      const [viewToolsEl, setViewToolsEl] = useState<HTMLDivElement | null>(null);
      return (
        <div>
          <div role="toolbar" aria-label="Card">
            <div ref={setToolsEl} />
            <div ref={setViewToolsEl} />
          </div>
          <PrototypeEditor
            cardId="proto-1"
            content={makePrototypeContent("fit")}
            editable
            active
            camera={{ x: -80, y: -80, zoom: 1 }}
            onCamera={onCamera}
            write={vi.fn()}
            step={vi.fn()}
            newId={() => "n1"}
            onFlush={() => () => {}}
            tools={toolsEl}
            viewTools={viewToolsEl}
          />
        </div>
      );
    }

    const { container } = render(<Host />);
    const stage = container.querySelector<HTMLElement>(".prototype-stage")!;
    setBox(stage, 0, 0, 1000, 700);
    await act(async () => {
      resizeSpy.trigger();
      await settle();
    });

    const cardTools = screen.getByRole("toolbar", { name: "Card" });
    const viewGroup = within(cardTools).getByRole("group", { name: "View" });
    const zoomOut = within(viewGroup).getByRole("button", { name: "Zoom out" });
    const resetZoom = within(viewGroup).getByRole("button", { name: "Reset zoom" });
    const zoomIn = within(viewGroup).getByRole("button", { name: "Zoom in" });
    const fitBtn = within(viewGroup).getByRole("button", { name: "Fit" });

    // No separate View toolbar exists outside the unified Card toolbar.
    expect(screen.queryByRole("toolbar", { name: "View" })).toBeNull();

    expect(stage.hasAttribute("data-locked")).toBe(true);
    expect(resetZoom.textContent).toBe("100%");
    expect(resetZoom.hasAttribute("disabled")).toBe(true);
    expect(fitBtn.getAttribute("title")).toBe("Fit viewport");

    const viewportEl = container.querySelector<HTMLElement>(".prototype-viewport")!;
    expect(viewportEl.style.width).toBe("");

    // Plain wheel passes through (does not pan or unlock).
    const plainWheel = new WheelEvent("wheel", {
      deltaY: 120,
      bubbles: true,
      cancelable: true,
    });
    stage.dispatchEvent(plainWheel);
    await act(settle);
    expect(plainWheel.defaultPrevented).toBe(false);
    expect(resetZoom.textContent).toBe("100%");

    // Zooming out unlocks Fit and widens logical viewport (> 100%).
    await user.click(zoomOut);
    await act(settle);
    expect(resetZoom.textContent).toBe("90%");
    expect(resetZoom.hasAttribute("disabled")).toBe(false);
    expect(stage.hasAttribute("data-locked")).toBe(false);
    expect(Number.parseFloat(viewportEl.style.width)).toBeGreaterThan(100);
    expect(onCamera).toHaveBeenCalled();

    // Zooming back in to 100% automatically re-locks full-bleed Fit at rest.
    await user.click(zoomIn);
    await act(settle);
    expect(resetZoom.textContent).toBe("100%");
    expect(resetZoom.hasAttribute("disabled")).toBe(true);
    expect(stage.hasAttribute("data-locked")).toBe(true);
    expect(viewportEl.style.width).toBe("");

    // Zooming out twice and clicking Reset zoom re-locks Fit from away from 100%.
    await user.click(zoomOut);
    await user.click(zoomOut);
    await act(settle);
    expect(resetZoom.textContent).toBe("80%");
    expect(resetZoom.hasAttribute("disabled")).toBe(false);
    await user.click(resetZoom);
    await act(settle);
    expect(resetZoom.textContent).toBe("100%");
    expect(resetZoom.hasAttribute("disabled")).toBe(true);
    expect(stage.hasAttribute("data-locked")).toBe(true);
    expect(viewportEl.style.width).toBe("");

    // Fit button restores from zoomed state.
    await user.click(zoomOut);
    await act(settle);
    expect(resetZoom.textContent).toBe("90%");
    await user.click(fitBtn);
    await act(settle);
    expect(resetZoom.textContent).toBe("100%");
    expect(stage.hasAttribute("data-locked")).toBe(true);

    assertNamedAgentControls();
  });

  test("prototype:camera postMessage bridge handles wheel, key, arm/disarm, and middle-drag pan", async () => {
    function Host({ content }: { content: CardContent }) {
      const [toolsEl, setToolsEl] = useState<HTMLDivElement | null>(null);
      return (
        <div>
          <div ref={setToolsEl} role="toolbar" aria-label="Card" />
          <PrototypeEditor
            cardId="proto-bridge"
            content={content}
            editable
            active
            camera={{ x: 0, y: 0, zoom: 1 }}
            onCamera={vi.fn()}
            write={vi.fn()}
            step={vi.fn()}
            newId={() => "n1"}
            onFlush={() => () => {}}
            tools={toolsEl}
          />
        </div>
      );
    }

    const initialContent = makePrototypeContent("mobile");
    const { container, rerender } = render(<Host content={initialContent} />);
    const stage = container.querySelector<HTMLElement>(".prototype-stage")!;
    const world = container.querySelector<HTMLElement>(".prototype-world")!;
    const shield = container.querySelector<HTMLElement>(".prototype-shield")!;
    const iframe = container.querySelector<HTMLIFrameElement>("iframe.prototype-frame")!;
    setBox(stage, 0, 0, 1000, 700);
    setBox(iframe, 300, 48, 280, 604);
    await act(async () => {
      resizeSpy.trigger();
      await settle();
    });

    const resetZoom = screen.getByRole("button", { name: "Reset zoom" });
    const fittedPercent = resetZoom.textContent;
    expect(fittedPercent).not.toBe("100%");

    // Key messages zoom in, out, and reset.
    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:camera", kind: "key", key: "+" });
      await settle();
    });
    expect(resetZoom.textContent).not.toBe(fittedPercent);

    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:camera", kind: "key", key: "0" });
      await settle();
    });
    expect(resetZoom.textContent).toBe(fittedPercent);

    // Wheel message maps iframe coordinates and ignores non-finite payloads.
    const beforeWheel = resetZoom.textContent;
    await act(async () => {
      dispatchFrameMessage(iframe, {
        type: "prototype:camera",
        kind: "wheel",
        deltaY: Number.NaN,
        x: 100,
        y: 100,
        width: 390,
        height: 844,
      });
      await settle();
    });
    expect(resetZoom.textContent).toBe(beforeWheel);

    await act(async () => {
      dispatchFrameMessage(iframe, {
        type: "prototype:camera",
        kind: "wheel",
        deltaY: -100,
        x: 195,
        y: 422,
        width: 390,
        height: 844,
      });
      await settle();
    });
    expect(Number.parseInt(resetZoom.textContent!, 10)).toBeGreaterThan(
      Number.parseInt(beforeWheel!, 10),
    );

    // Arm raises live shield; disarms on host blur, frame blur, prototype:ready, and frameKey remount.
    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:camera", kind: "arm", armed: true });
      await settle();
    });
    expect(shield.hasAttribute("data-active")).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await settle();
    });
    expect(shield.hasAttribute("data-active")).toBe(false);

    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:camera", kind: "arm", armed: true });
      await settle();
    });
    expect(shield.hasAttribute("data-active")).toBe(true);
    fireEvent.blur(iframe);
    await act(settle);
    expect(shield.hasAttribute("data-active")).toBe(false);

    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:camera", kind: "arm", armed: true });
      await settle();
    });
    expect(shield.hasAttribute("data-active")).toBe(true);
    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:ready" });
      await settle();
    });
    expect(shield.hasAttribute("data-active")).toBe(false);

    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:camera", kind: "arm", armed: true });
      await settle();
    });
    expect(shield.hasAttribute("data-active")).toBe(true);
    // Remounting with a new content object changes frameKey and disarms shield.
    rerender(<Host content={makePrototypeContent("mobile")} />);
    await act(settle);
    expect(shield.hasAttribute("data-active")).toBe(false);

    // Middle-drag pan messages coalesce per animation frame and translate the world.
    const nextFrame = container.querySelector<HTMLIFrameElement>("iframe.prototype-frame")!;
    const beforeStyle = world.getAttribute("style");
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    try {
      dispatchFrameMessage(nextFrame, { type: "prototype:camera", kind: "pan", dx: 12, dy: -8 });
      dispatchFrameMessage(nextFrame, { type: "prototype:camera", kind: "pan", dx: 18, dy: -12 });
      expect(rafQueue.length).toBe(1);
      act(() => {
        for (const cb of rafQueue.splice(0, rafQueue.length)) cb(16);
      });
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
    await act(settle);
    expect(world.getAttribute("style")).not.toBe(beforeStyle);
    await act(async () => {
      dispatchFrameMessage(nextFrame, { type: "prototype:camera", kind: "pan-end" });
      await settle();
    });
    expect(shield.hasAttribute("data-active")).toBe(false);
  });

  test("ErrorIndicator renders a Popover that opens, clears errors, and dismisses", async () => {
    const user = userEvent.setup();

    function Host() {
      const [toolsEl, setToolsEl] = useState<HTMLDivElement | null>(null);
      return (
        <div>
          <div ref={setToolsEl} role="toolbar" aria-label="Card" />
          <PrototypeEditor
            cardId="proto-err"
            content={makePrototypeContent("fit")}
            editable
            active
            camera={{ x: 0, y: 0, zoom: 1 }}
            onCamera={vi.fn()}
            write={vi.fn()}
            step={vi.fn()}
            newId={() => "n1"}
            onFlush={() => () => {}}
            tools={toolsEl}
          />
        </div>
      );
    }

    const { container } = render(<Host />);
    const iframe = container.querySelector<HTMLIFrameElement>("iframe.prototype-frame")!;
    expect(screen.queryByRole("button", { name: /error/ })).toBeNull();

    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:error", message: "Boom in prototype" });
      await settle();
    });

    const trigger = screen.getByRole("button", { name: "1 error" });
    await user.click(trigger);
    const log = screen.getByRole("log", { name: "Prototype errors" });
    expect(within(log).getByText("Boom in prototype")).toBeTruthy();

    await user.keyboard("{Escape}");
    await act(settle);
    expect(screen.queryByRole("log", { name: "Prototype errors" })).toBeNull();

    await user.click(trigger);
    const clearBtn = within(screen.getByRole("log", { name: "Prototype errors" })).getByRole(
      "button",
      { name: "Clear prototype errors" },
    );
    await user.click(clearBtn);
    await act(settle);
    expect(screen.queryByRole("button", { name: "1 error" })).toBeNull();
  });
});

describe("BoardToolbar Menu + Input and Board CanvasSurface/CanvasItems", () => {
  beforeEach(() => {
    stubScope();
  });

  test("AddCard uses ui-sdk Menu, CanvasName uses Input, and controls are agent-discoverable", async () => {
    const user = userEvent.setup();
    const onRename = vi.fn();
    const onAdd = vi.fn();

    render(
      <BoardToolbar
        name="Architecture"
        onRename={onRename}
        history={{ canUndo: true, canRedo: false, undoLabel: "Add card" }}
        selected={1}
        onAdd={onAdd}
        onStep={vi.fn()}
        onOpen={vi.fn()}
        onRestack={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const nameField = screen.getByLabelText("Canvas name") as HTMLInputElement;
    expect(nameField.className).toContain("fm-input");
    await user.clear(nameField);
    await user.type(nameField, "Renamed board{Enter}");
    expect(onRename).toHaveBeenCalledWith("Renamed board");

    const addTrigger = screen.getByRole("button", { name: "Add card" });
    await user.click(addTrigger);
    const menu = screen.getByRole("menu", { name: "Card types" });
    expect(menu.className).toContain("fm-menu");
    await user.click(within(menu).getByRole("menuitem", { name: "UI prototype" }));
    expect(onAdd).toHaveBeenCalledWith("prototype", "UI prototype");
    expect(screen.queryByRole("menu", { name: "Card types" })).toBeNull();

    assertNamedAgentControls();
  });

  test("Board pans live on CanvasSurface without re-rendering and renders unified Board dock", async () => {
    const user = userEvent.setup();
    const { saveCanvasToolbar } = stubScope();
    const onCamera = vi.fn();
    const snapshot: CanvasSnapshot = {
      board: {
        version: 1,
        cards: {
          c1: { type: "prototype", title: "Alpha", x: 40, y: 40, w: 320, h: 220, z: "a0" },
        },
      },
      cards: {
        c1: { type: "prototype", typeVersion: 1, version: 1, content: {} },
      },
      history: { "": { canUndo: false, canRedo: false } },
    };

    const onOpen = vi.fn();
    const write = vi.fn().mockResolvedValue({ ok: true, refs: {} });

    const { container } = render(
      <Board
        tabId="tab-1"
        name="Board"
        onRename={vi.fn()}
        snapshot={snapshot}
        camera={defaultCamera}
        editable
        active
        onCamera={onCamera}
        onOpen={onOpen}
        write={write}
        step={vi.fn()}
      />,
    );

    const surface = screen.getByLabelText("Canvas board");
    setBox(surface, 0, 0, 1000, 700);
    const world = container.querySelector<HTMLElement>(".canvas-layer")!;
    const beforeTransform = world.getAttribute("style");

    surface.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 40, deltaY: 20, bubbles: true, cancelable: true }),
    );
    await act(settle);
    expect(world.getAttribute("style")).not.toBe(beforeTransform);
    expect(onCamera).toHaveBeenCalled();

    // Unified Board dock sits outside CanvasSurface so Enter/Delete on its buttons do not open/delete cards.
    const boardBar = screen.getByRole("toolbar", { name: "Board" });
    const viewGroup = within(boardBar).getByRole("group", { name: "View" });
    const fitBtn = within(viewGroup).getByRole("button", { name: "Fit" });
    expect(fitBtn.getAttribute("title")).toBe("Fit all cards");
    expect(surface.contains(boardBar)).toBe(false);
    expect(screen.queryByRole("toolbar", { name: "View" })).toBeNull();
    // Board omits the top-right Chat latch.
    expect(screen.queryByRole("button", { name: /chat/i })).toBeNull();

    const card = container.querySelector<HTMLElement>(".canvas-card")!;
    card.focus();
    await act(settle);
    fitBtn.focus();
    fireEvent.keyDown(fitBtn, { key: "Enter" });
    fireEvent.keyDown(fitBtn, { key: "Delete" });
    expect(onOpen).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    // Window Space arms panning even when focus is on a toolbar button outside the surface.
    const addBtn = screen.getByRole("button", { name: "Add card" });
    addBtn.focus();
    fireEvent.keyDown(addBtn, { key: " ", code: "Space" });
    await act(settle);
    expect(surface.hasAttribute("data-armed")).toBe(true);
    fireEvent.keyUp(addBtn, { key: " ", code: "Space" });
    await act(settle);
    expect(surface.hasAttribute("data-armed")).toBe(false);

    // Bottom-right brass end-cap stows and reveals the unified Board dock and persists state.
    const dock = container.querySelector<HTMLElement>(".canvas-dock")!;
    const clip = container.querySelector<HTMLElement>(".canvas-dock-clip")!;
    expect(dock.getAttribute("data-stowed")).toBeNull();
    const hideTools = screen.getByRole("button", { name: "Hide tools" });
    expect(hideTools.getAttribute("aria-expanded")).toBe("true");
    await user.click(hideTools);
    await act(settle);
    expect(dock.getAttribute("data-stowed")).toBe("true");
    expect(clip.getAttribute("aria-hidden")).toBe("true");
    expect(clip.hasAttribute("inert")).toBe(true);
    expect(saveCanvasToolbar).toHaveBeenLastCalledWith({ stowed: true });

    const showTools = screen.getByRole("button", { name: "Show tools" });
    expect(showTools.getAttribute("aria-expanded")).toBe("false");
    await user.click(showTools);
    await act(settle);
    expect(dock.getAttribute("data-stowed")).toBeNull();
    expect(saveCanvasToolbar).toHaveBeenLastCalledWith({ stowed: false });
  });
});

describe("CardEditor Resizable ChatResizer", () => {
  let resizeSpy: ReturnType<typeof spyResizeObserver>;

  beforeEach(() => {
    resizeSpy = spyResizeObserver();
  });

  afterEach(() => {
    resizeSpy.restore();
    vi.restoreAllMocks();
  });

  test("supports keyboard resize, Home reset to 360px, pointer drag recovery, and agent inspection", async () => {
    const user = userEvent.setup();
    const { saveCanvasChatPanel, emitChatPanel } = stubScope();

    const { container } = render(
      <SettingsContext.Provider
        value={{
          settings: { cardChatEnabled: true } as SettingsView,
          openSettings: vi.fn(),
        }}
      >
        <CardEditor
          tabId="tab-1"
          cardId="card-1"
          card={{ type: "prototype", title: "Proto", x: 0, y: 0, w: 400, h: 300, z: "a0" }}
          row={{ type: "prototype", typeVersion: 1, version: 1, content: {} }}
          highlighted={undefined}
          history={{ canUndo: false, canRedo: false }}
          editable
          active
          camera={{ x: 0, y: 0, zoom: 1 }}
          onCamera={vi.fn()}
          onBack={vi.fn()}
          write={vi.fn().mockResolvedValue({ ok: true, refs: {} })}
          step={vi.fn()}
          newId={() => "n1"}
          onFlush={() => () => {}}
        />
      </SettingsContext.Provider>,
    );

    const editorEl = container.querySelector<HTMLElement>(".canvas-card-editor")!;
    setBox(editorEl, 0, 0, 1200, 800);
    await act(async () => {
      resizeSpy.trigger();
      await settle();
    });

    const separator = screen.getByRole("separator", { name: "Resize chat panel" });
    const panels = editorEl.querySelectorAll<HTMLElement>('[data-slot="resizable-panel"]');
    setBox(panels[0]!, 0, 0, 838, 800);
    setBox(separator, 838, 0, 5, 800);
    setBox(panels[1]!, 843, 0, 357, 800);
    expect(separator).toBeTruthy();

    // Shift+ArrowLeft grows the chat panel and commits the persisted width.
    separator.focus();
    await user.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    await act(settle);
    expect(saveCanvasChatPanel).toHaveBeenCalled();
    const afterKey = saveCanvasChatPanel.mock.calls.at(-1)?.[0] as { width: number };
    expect(afterKey.width).toBeGreaterThan(360);

    // Home resets width to 360px.
    await user.keyboard("{Home}");
    await act(settle);
    expect(saveCanvasChatPanel).toHaveBeenLastCalledWith(
      expect.objectContaining({ hidden: false }),
    );

    // Secondary button never enters resizing state.
    const handleCapture = attachCaptureMock(separator, { allowRecapture: false });
    separator.dispatchEvent(
      pointerEvent("pointerdown", 840, 200, { pointerId: 2, button: 2, buttons: 2 }),
    );
    await act(settle);
    expect(editorEl.getAttribute("data-resizing")).toBeNull();

    // Pointer drag sets data-resizing="true" and captures on the handle; clears on window blur and lostpointercapture.
    separator.dispatchEvent(pointerEvent("pointerdown", 840, 200, { pointerId: 3 }));
    document.dispatchEvent(pointerEvent("pointermove", 800, 200, { pointerId: 3 }));
    await act(settle);
    expect(editorEl.getAttribute("data-resizing")).toBe("true");
    expect(handleCapture.active.has(3)).toBe(true);

    window.dispatchEvent(new Event("blur"));
    await act(settle);
    expect(editorEl.getAttribute("data-resizing")).toBeNull();

    separator.dispatchEvent(pointerEvent("pointerdown", 840, 200, { pointerId: 4 }));
    document.dispatchEvent(pointerEvent("pointermove", 790, 200, { pointerId: 4 }));
    await act(settle);
    expect(editorEl.getAttribute("data-resizing")).toBe("true");
    handleCapture.lose(4);
    await act(settle);
    expect(editorEl.getAttribute("data-resizing")).toBeNull();

    // Normal drag commits width and clears data-resizing.
    const commitsBeforeDrag = saveCanvasChatPanel.mock.calls.length;
    separator.dispatchEvent(pointerEvent("pointerdown", 840, 200, { pointerId: 5 }));
    document.dispatchEvent(pointerEvent("pointermove", 760, 200, { pointerId: 5 }));
    await act(settle);
    expect(editorEl.getAttribute("data-resizing")).toBe("true");
    document.dispatchEvent(pointerEvent("pointerup", 760, 200, { pointerId: 5, buttons: 0 }));
    await act(settle);
    expect(editorEl.getAttribute("data-resizing")).toBeNull();
    expect(saveCanvasChatPanel.mock.calls.length).toBeGreaterThan(commitsBeforeDrag);
    const afterDrag = saveCanvasChatPanel.mock.calls.at(-1)?.[0] as { width: number };
    expect(afterDrag.width).toBeGreaterThan(360);

    // Hiding chat mid-drag (as when Hide chat is clicked in the native chat view) clears data-resizing cleanly.
    separator.dispatchEvent(pointerEvent("pointerdown", 840, 200, { pointerId: 6 }));
    document.dispatchEvent(pointerEvent("pointermove", 780, 200, { pointerId: 6 }));
    await act(settle);
    expect(editorEl.getAttribute("data-resizing")).toBe("true");
    await act(async () => {
      emitChatPanel({ width: afterDrag.width, hidden: true });
      await settle();
    });
    expect(screen.queryByRole("separator", { name: "Resize chat panel" })).toBeNull();
    expect(editorEl.getAttribute("data-resizing")).toBeNull();
    document.dispatchEvent(pointerEvent("pointerup", 780, 200, { pointerId: 6, buttons: 0 }));
    await user.click(screen.getByRole("button", { name: "Show chat" }));
    await act(settle);
    expect(screen.getByRole("separator", { name: "Resize chat panel" })).toBeTruthy();

    // Agent snapshot sees all controls with names.
    assertNamedAgentControls();
  });

  test("dual right-edge brass latches support click and horizontal drag without double-toggling, and prototype errors unlatch a stowed dock", async () => {
    const user = userEvent.setup();
    const { saveCanvasChatPanel, saveCanvasToolbar } = stubScope();

    const { container } = render(
      <SettingsContext.Provider
        value={{
          settings: { cardChatEnabled: true } as SettingsView,
          openSettings: vi.fn(),
        }}
      >
        <CardEditor
          tabId="tab-1"
          cardId="card-1"
          card={{ type: "prototype", title: "Proto", x: 0, y: 0, w: 400, h: 300, z: "a0" }}
          row={{
            type: "prototype",
            typeVersion: 1,
            version: 1,
            content: makePrototypeContent("fit"),
          }}
          highlighted={undefined}
          history={{ canUndo: false, canRedo: false }}
          editable
          active
          camera={{ x: 0, y: 0, zoom: 1 }}
          onCamera={vi.fn()}
          onBack={vi.fn()}
          write={vi.fn().mockResolvedValue({ ok: true, refs: {} })}
          step={vi.fn()}
          newId={() => "n1"}
          onFlush={() => () => {}}
        />
      </SettingsContext.Provider>,
    );
    await act(settle);

    const cardToolbar = screen.getByRole("toolbar", { name: "Card" });
    // Chat toggle lives on the top-right ChatLatch, not duplicated inside the Card toolbar.
    expect(within(cardToolbar).queryByRole("button", { name: /chat/i })).toBeNull();
    // Zoom/fit live inside the unified Card toolbar, with no separate View toolbar.
    expect(within(cardToolbar).getByRole("group", { name: "View" })).toBeTruthy();
    expect(screen.queryByRole("toolbar", { name: "View" })).toBeNull();

    // Dragging the top-right ChatLatch right closes chat without double-toggling on the trailing click.
    const chatLatch = screen.getByRole("button", { name: "Hide chat" });
    expect(chatLatch.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      chatLatch.dispatchEvent(pointerEvent("pointerdown", 800, 24, { pointerId: 11 }));
      document.dispatchEvent(pointerEvent("pointermove", 828, 24, { pointerId: 11 }));
      document.dispatchEvent(pointerEvent("pointerup", 828, 24, { pointerId: 11, buttons: 0 }));
      chatLatch.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await act(settle);
    expect(saveCanvasChatPanel).toHaveBeenLastCalledWith(expect.objectContaining({ hidden: true }));
    expect(screen.getByRole("button", { name: "Show chat" }).getAttribute("aria-expanded")).toBe(
      "false",
    );

    // Dragging left reopens chat cleanly.
    const closedChatLatch = screen.getByRole("button", { name: "Show chat" });
    act(() => {
      closedChatLatch.dispatchEvent(pointerEvent("pointerdown", 800, 24, { pointerId: 12 }));
      document.dispatchEvent(pointerEvent("pointermove", 772, 24, { pointerId: 12 }));
      document.dispatchEvent(pointerEvent("pointerup", 772, 24, { pointerId: 12, buttons: 0 }));
      closedChatLatch.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await act(settle);
    expect(saveCanvasChatPanel).toHaveBeenLastCalledWith(
      expect.objectContaining({ hidden: false }),
    );
    expect(screen.getByRole("button", { name: "Hide chat" }).getAttribute("aria-expanded")).toBe(
      "true",
    );

    // Dragging the bottom-right brass end-cap right stows the dock without double-toggling.
    const dock = container.querySelector<HTMLElement>(".canvas-dock")!;
    const dockCap = screen.getByRole("button", { name: "Hide tools" });
    act(() => {
      dockCap.dispatchEvent(pointerEvent("pointerdown", 800, 760, { pointerId: 13 }));
      document.dispatchEvent(pointerEvent("pointermove", 824, 760, { pointerId: 13 }));
      document.dispatchEvent(pointerEvent("pointerup", 824, 760, { pointerId: 13, buttons: 0 }));
      dockCap.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await act(settle);
    expect(dock.getAttribute("data-stowed")).toBe("true");
    expect(saveCanvasToolbar).toHaveBeenLastCalledWith({ stowed: true });

    // An uncaught prototype error automatically unlatches the stowed dock so ErrorIndicator is visible.
    const iframe = container.querySelector<HTMLIFrameElement>("iframe.prototype-frame")!;
    await act(async () => {
      dispatchFrameMessage(iframe, { type: "prototype:error", message: "Uncaught while stowed" });
      await settle();
    });
    expect(dock.getAttribute("data-stowed")).toBeNull();
    expect(saveCanvasToolbar).toHaveBeenLastCalledWith({ stowed: false });
    expect(screen.getByRole("button", { name: "1 error" })).toBeTruthy();

    // Clicking the end-cap stows again; dragging left off the button (with no trailing click)
    // opens it and still allows keyboard activation immediately afterward.
    await user.click(screen.getByRole("button", { name: "Hide tools" }));
    await act(settle);
    expect(dock.getAttribute("data-stowed")).toBe("true");
    const stowedCap = screen.getByRole("button", { name: "Show tools" });
    act(() => {
      stowedCap.dispatchEvent(pointerEvent("pointerdown", 800, 760, { pointerId: 14 }));
      document.dispatchEvent(pointerEvent("pointermove", 772, 760, { pointerId: 14 }));
      document.dispatchEvent(pointerEvent("pointerup", 772, 760, { pointerId: 14, buttons: 0 }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await settle();
    });
    expect(dock.getAttribute("data-stowed")).toBeNull();
    const openCap = screen.getByRole("button", { name: "Hide tools" });
    openCap.focus();
    await user.keyboard("{Enter}");
    await act(settle);
    expect(dock.getAttribute("data-stowed")).toBe("true");
    await user.keyboard("{Enter}");
    await act(settle);
    expect(dock.getAttribute("data-stowed")).toBeNull();
  });
});

describe("prototype runtime camera event forwarding", () => {
  test("forwards Ctrl+wheel, Ctrl+±/0, non-interactive Space arm/disarm, and middle-drag screenX/Y pan", async () => {
    vi.resetModules();
    const cameraMeta = document.createElement("meta");
    cameraMeta.name = "scope-camera";
    cameraMeta.content = "1";
    document.head.append(cameraMeta);

    const posted: Record<string, unknown>[] = [];
    const fakeParent = {
      postMessage: vi.fn((msg: Record<string, unknown>) => {
        posted.push(msg);
      }),
    };
    const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", { configurable: true, value: fakeParent });

    try {
      await import("../../apps/desktop/src/prototype/ui-sdk/runtime.ts");
      posted.length = 0;

      // Plain wheel is ignored; Ctrl+wheel posts normalized wheel message and prevents default.
      const plainWheel = new WheelEvent("wheel", { deltaY: 80, bubbles: true, cancelable: true });
      window.dispatchEvent(plainWheel);
      expect(plainWheel.defaultPrevented).toBe(false);
      expect(posted).toEqual([]);

      const ctrlWheel = new WheelEvent("wheel", {
        deltaY: -120,
        clientX: 150,
        clientY: 220,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ctrlWheel);
      expect(ctrlWheel.defaultPrevented).toBe(true);
      expect(posted.at(-1)).toEqual({
        type: "prototype:camera",
        kind: "wheel",
        deltaY: -120,
        x: 150,
        y: 220,
        width: window.innerWidth,
        height: window.innerHeight,
      });

      // Ctrl+= / Ctrl+- / Ctrl+0 forward keys; typing targets are ignored.
      posted.length = 0;
      const input = document.createElement("input");
      document.body.append(input);
      try {
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "+",
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(posted).toEqual([]);

        const zoomInKey = new KeyboardEvent("keydown", {
          key: "=",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        });
        document.body.dispatchEvent(zoomInKey);
        expect(zoomInKey.defaultPrevented).toBe(true);
        expect(posted.at(-1)).toEqual({ type: "prototype:camera", kind: "key", key: "=" });
      } finally {
        input.remove();
      }

      // Space on a button does not arm; Space on non-interactive element arms and disarms on keyup/blur.
      posted.length = 0;
      const btn = document.createElement("button");
      document.body.append(btn);
      try {
        btn.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: " ",
            code: "Space",
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(posted).toEqual([]);

        document.body.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: " ",
            code: "Space",
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(posted).toEqual([{ type: "prototype:camera", kind: "arm", armed: true }]);

        window.dispatchEvent(new Event("blur"));
        expect(posted.at(-1)).toEqual({ type: "prototype:camera", kind: "arm", armed: false });
      } finally {
        btn.remove();
      }

      // Middle-button drag forwards screenX/screenY deltas and pan-end.
      posted.length = 0;
      attachCaptureMock(document.documentElement);
      const makeScreenPointer = (
        type: string,
        screenX: number,
        screenY: number,
        init: Partial<MouseEventInit> = {},
      ) => {
        const event = pointerEvent(type, 100, 100, {
          button: 1,
          buttons: type === "pointerup" ? 0 : 4,
          pointerId: 11,
          ...init,
        });
        Object.defineProperties(event, {
          screenX: { configurable: true, value: screenX },
          screenY: { configurable: true, value: screenY },
        });
        return event;
      };

      document.body.dispatchEvent(makeScreenPointer("pointerdown", 500, 300));
      document.dispatchEvent(makeScreenPointer("pointermove", 530, 285));
      await act(settle);
      document.dispatchEvent(makeScreenPointer("pointerup", 530, 285));
      await act(settle);
      expect(posted).toEqual([
        { type: "prototype:camera", kind: "pan", dx: 30, dy: -15 },
        { type: "prototype:camera", kind: "pan-end" },
      ]);
    } finally {
      cameraMeta.remove();
      if (originalParent) Object.defineProperty(window, "parent", originalParent);
      else Reflect.deleteProperty(window, "parent");
    }
  });
});
