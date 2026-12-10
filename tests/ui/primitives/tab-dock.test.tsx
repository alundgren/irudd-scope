import { act, render, screen } from "@testing-library/react";
import { checkServer, mount, settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useState } from "react";
import { describe, expect, test, vi } from "vite-plus/test";
import {
  tabDock,
  type DropTarget,
} from "../../../apps/desktop/src/renderer/primitives/tab-dock.ts";
import {
  TabDock,
  TabDockDrawer,
  TabDockDrawerTrigger,
  TabDockRow,
  TabDockStrip,
  TabDockTab,
  TabDockTrash,
} from "../../../apps/desktop/src/renderer/primitives/tab-dock-react.tsx";

function pointerEvent(type: string, clientX = 0, clientY = 0): PointerEvent {
  const Ctor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX,
    clientY,
  }) as PointerEvent;
  return Object.defineProperties(event, {
    pointerId: { configurable: true, value: 1 },
    pointerType: { configurable: true, value: "mouse" },
    isPrimary: { configurable: true, value: true },
  });
}

const DOCK_MARKUP = `<root aria-label="Open tabs">
  <drawer-trigger><button type="button">Tabs</button></drawer-trigger>
  <strip>
    <tab value="a"><button type="button">Alpha</button><button type="button" data-tab-drag-ignore>Close A</button></tab>
    <tab value="b"><button type="button">Beta</button></tab>
    <tab value="c"><button type="button">Gamma</button></tab>
  </strip>
  <drawer>
    <row value="a"><button type="button">Alpha</button></row>
    <row value="b"><button type="button">Beta</button></row>
    <row value="c"><button type="button">Gamma</button></row>
  </drawer>
  <trash><button type="button">Trashcan</button></trash>
</root>`;

describe("tabDock pointer drag, drop targets, dwell, and cancel", () => {
  test("horizontal strip reorder sets live drag attributes, suppresses selection, and commits on drop", async () => {
    const onReorder = vi.fn();
    let target: DropTarget | null = null;
    const view = mount(
      tabDock,
      {
        defaultItems: ["a", "b", "c"],
        hitTest: () => target,
        onReorder,
      },
      DOCK_MARKUP,
    );
    try {
      const tabA = view.part("tab", "a")!;
      const tabC = view.part("tab", "c")!;

      target = { zone: "strip", kind: "list", target: "c", edge: "after" };
      tabA.dispatchEvent(pointerEvent("pointerdown", 20, 10));
      document.dispatchEvent(pointerEvent("pointermove", 80, 10));
      await view.settle();

      expect(view.state.drag).toEqual({ key: "a", over: target });
      expect(view.root.hasAttribute("data-dragging")).toBe(true);
      expect(tabA.hasAttribute("data-dragging")).toBe(true);
      expect(tabC.getAttribute("data-drop-edge")).toBe("after");
      expect(document.body.style.userSelect).toBe("none");

      target = { zone: "strip", kind: "list", target: "b", edge: "before" };
      document.dispatchEvent(pointerEvent("pointermove", 55, 10));
      await view.settle();
      expect(tabC.hasAttribute("data-drop-edge")).toBe(false);
      expect(view.part("tab", "b")!.getAttribute("data-drop-edge")).toBe("before");

      document.dispatchEvent(pointerEvent("pointerup", 55, 10));
      await view.settle();

      expect(view.state.drag).toBeNull();
      expect(tabA.hasAttribute("data-dragging")).toBe(false);
      expect(document.body.style.userSelect).toBe("");
      // Dropping "a" before "b" leaves ["a", "b", "c"] unchanged, so onReorder is skipped.
      expect(onReorder).not.toHaveBeenCalled();
      expect(view.state.items).toEqual(["a", "b", "c"]);

      target = { zone: "strip", kind: "list", target: "c", edge: "after" };
      tabA.dispatchEvent(pointerEvent("pointerdown", 20, 10));
      document.dispatchEvent(pointerEvent("pointermove", 90, 10));
      await view.settle();
      document.dispatchEvent(pointerEvent("pointerup", 90, 10));
      await view.settle();

      expect(view.state.items).toEqual(["b", "c", "a"]);
      expect(view.changes.at(-1)).toMatchObject({ key: "items", reason: "drag" });
    } finally {
      view.unmount();
    }
  });

  test("vertical drawer reorder hit-tests via elementFromPoint and midpoint, including mid-drag mounted zones", async () => {
    const onReorder = vi.fn();
    let currentHit: Element | null = null;
    const hitSpy = vi.spyOn(document, "elementFromPoint").mockImplementation(() => currentHit);
    const view = mount(
      tabDock,
      {
        defaultItems: ["a", "b", "c"],
        onReorder,
      },
      `<root aria-label="Open tabs">
        <strip>
          <tab value="a"><button type="button">Alpha</button></tab>
          <tab value="b"><button type="button">Beta</button></tab>
          <tab value="c"><button type="button">Gamma</button></tab>
        </strip>
      </root>`,
    );
    try {
      const tabA = view.part("tab", "a")!;

      tabA.dispatchEvent(pointerEvent("pointerdown", 20, 10));
      document.dispatchEvent(pointerEvent("pointermove", 25, 10));
      await view.settle();

      // Mount a drawer zone mid-drag with zero prior registration.
      const drawer = document.createElement("div");
      drawer.dataset.dropZone = "drawer";
      drawer.dataset.dropKind = "list";
      drawer.dataset.dropAxis = "vertical";
      const rowC = document.createElement("div");
      rowC.dataset.dropItem = "c";
      rowC.getBoundingClientRect = () => new DOMRect(0, 100, 200, 40);
      drawer.append(rowC);
      view.root.append(drawer);

      // Upper half -> "before", lower half -> "after".
      currentHit = rowC;
      document.dispatchEvent(pointerEvent("pointermove", 50, 110));
      await view.settle();
      expect(view.state.drag?.over).toEqual({
        zone: "drawer",
        kind: "list",
        target: "c",
        edge: "before",
      });

      document.dispatchEvent(pointerEvent("pointermove", 50, 132));
      await view.settle();
      expect(view.state.drag?.over).toEqual({
        zone: "drawer",
        kind: "list",
        target: "c",
        edge: "after",
      });

      document.dispatchEvent(pointerEvent("pointerup", 50, 132));
      await view.settle();
      expect(onReorder).toHaveBeenCalledWith(
        "a",
        "c",
        "after",
        expect.objectContaining({ reason: "drag" }),
      );
      expect(view.state.items).toEqual(["b", "c", "a"]);
    } finally {
      hitSpy.mockRestore();
      view.unmount();
    }
  });

  test("350ms dwell on drawer-trigger fires onOpenRequest and cancels if pointer leaves early", async () => {
    vi.useFakeTimers();
    const onOpenRequest = vi.fn();
    let target: DropTarget | null = null;
    const view = mount(
      tabDock,
      {
        defaultItems: ["a", "b"],
        hitTest: () => target,
        onOpenRequest,
      },
      DOCK_MARKUP,
    );
    try {
      const tabA = view.part("tab", "a")!;
      const trigger = view.part("drawer-trigger")!;

      target = { zone: "drawer-trigger", kind: "dwell" };
      tabA.dispatchEvent(pointerEvent("pointerdown", 50, 10));
      document.dispatchEvent(pointerEvent("pointermove", 10, 10));
      vi.advanceTimersByTime(16);
      expect(trigger.hasAttribute("data-drop-target")).toBe(true);

      // Leave before 350ms -> timer must cancel.
      vi.advanceTimersByTime(250);
      target = null;
      document.dispatchEvent(pointerEvent("pointermove", 120, 10));
      vi.advanceTimersByTime(200);
      expect(onOpenRequest).not.toHaveBeenCalled();

      // Hover again and stay 350ms -> fires once with reason "drag-hover".
      target = { zone: "drawer-trigger", kind: "dwell" };
      document.dispatchEvent(pointerEvent("pointermove", 10, 10));
      vi.advanceTimersByTime(340);
      expect(onOpenRequest).not.toHaveBeenCalled();
      vi.advanceTimersByTime(30);
      expect(onOpenRequest).toHaveBeenCalledTimes(1);
      expect(onOpenRequest).toHaveBeenCalledWith({ reason: "drag-hover" });

      document.dispatchEvent(pointerEvent("pointerup", 10, 10));
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  test("Trashcan sink highlights data-drop-target and invokes onClose on drop", async () => {
    const onClose = vi.fn();
    let target: DropTarget | null = null;
    const view = mount(
      tabDock,
      {
        defaultItems: ["a", "b", "c"],
        hitTest: () => target,
        onClose,
      },
      DOCK_MARKUP,
    );
    try {
      const rowB = view.part("row", "b")!;
      const trash = view.part("trash")!;

      target = { zone: "trash", kind: "sink" };
      rowB.dispatchEvent(pointerEvent("pointerdown", 30, 60));
      document.dispatchEvent(pointerEvent("pointermove", 30, 180));
      await view.settle();

      expect(rowB.hasAttribute("data-dragging")).toBe(true);
      expect(trash.hasAttribute("data-drop-target")).toBe(true);

      document.dispatchEvent(pointerEvent("pointerup", 30, 180));
      await view.settle();

      expect(trash.hasAttribute("data-drop-target")).toBe(false);
      expect(onClose).toHaveBeenCalledWith("b", expect.objectContaining({ reason: "drag" }));
      expect(view.state.items).toEqual(["a", "c"]);
    } finally {
      view.unmount();
    }
  });

  test("[data-tab-drag-ignore] blocks pointer drag and Delete shortcut", async () => {
    const onReorder = vi.fn();
    const onClose = vi.fn();
    const view = mount(
      tabDock,
      {
        defaultItems: ["a", "b"],
        hitTest: () => ({ zone: "strip", kind: "list", target: "b", edge: "after" }),
        onReorder,
        onClose,
      },
      DOCK_MARKUP,
    );
    try {
      const ignoredBtn = view
        .part("tab", "a")!
        .querySelector("[data-tab-drag-ignore]") as HTMLButtonElement;
      ignoredBtn.dispatchEvent(pointerEvent("pointerdown", 10, 10));
      document.dispatchEvent(pointerEvent("pointermove", 100, 10));
      await view.settle();

      expect(view.state.drag).toBeNull();
      expect(document.body.style.userSelect).toBe("");
      document.dispatchEvent(pointerEvent("pointerup", 100, 10));
      await view.settle();
      expect(onReorder).not.toHaveBeenCalled();

      ignoredBtn.focus();
      await view.keys("Delete");
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  test("Escape cancels an active drag cleanly without committing or leaking to ancestors", async () => {
    const onReorder = vi.fn();
    const ancestorEscape = vi.fn();
    const onAncestor = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) ancestorEscape();
    };
    document.body.addEventListener("keydown", onAncestor);
    const view = mount(
      tabDock,
      {
        defaultItems: ["a", "b", "c"],
        hitTest: () => ({ zone: "strip", kind: "list", target: "c", edge: "after" }),
        onReorder,
      },
      DOCK_MARKUP,
    );
    try {
      const tabA = view.part("tab", "a")!;
      tabA.dispatchEvent(pointerEvent("pointerdown", 10, 10));
      document.dispatchEvent(pointerEvent("pointermove", 90, 10));
      await view.settle();

      expect(view.state.drag).not.toBeNull();
      expect(document.body.style.userSelect).toBe("none");

      view.root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await view.settle();

      expect(view.state.drag).toBeNull();
      expect(tabA.hasAttribute("data-dragging")).toBe(false);
      expect(view.part("tab", "c")!.hasAttribute("data-drop-edge")).toBe(false);
      expect(document.body.style.userSelect).toBe("");
      expect(onReorder).not.toHaveBeenCalled();
      expect(ancestorEscape).not.toHaveBeenCalled();
    } finally {
      document.body.removeEventListener("keydown", onAncestor);
      view.unmount();
    }
  });
});

describe("tabDock keyboard, server rendering, and agent actions", () => {
  test("Alt+ArrowLeft/Right (LTR and RTL), Alt+ArrowUp/Down, and Delete reorder and close", async () => {
    const onReorder = vi.fn();
    const onClose = vi.fn();
    const view = mount(tabDock, { defaultItems: ["a", "b", "c"], onReorder, onClose }, DOCK_MARKUP);
    try {
      const tabButtonA = view.part("tab", "a")!.querySelector("button")!;
      tabButtonA.focus();
      await view.keys("Alt+ArrowRight");
      expect(view.state.items).toEqual(["b", "a", "c"]);
      expect(onReorder).toHaveBeenLastCalledWith(
        "a",
        "b",
        "after",
        expect.objectContaining({ reason: "keyboard" }),
      );

      await view.keys("Alt+ArrowLeft");
      expect(view.state.items).toEqual(["a", "b", "c"]);

      const rowButtonC = view.part("row", "c")!.querySelector("button")!;
      rowButtonC.focus();
      await view.keys("Alt+ArrowUp");
      expect(view.state.items).toEqual(["a", "c", "b"]);
      await view.keys("Alt+ArrowDown");
      expect(view.state.items).toEqual(["a", "b", "c"]);

      await view.keys("Delete");
      expect(onClose).toHaveBeenCalledWith("c", expect.objectContaining({ reason: "keyboard" }));
      expect(view.state.items).toEqual(["a", "b"]);
    } finally {
      view.unmount();
    }

    // RTL reverses horizontal Alt+ArrowLeft / Alt+ArrowRight.
    document.documentElement.dir = "rtl";
    const rtlView = mount(tabDock, { defaultItems: ["a", "b", "c"] }, DOCK_MARKUP);
    try {
      rtlView.part("tab", "a")!.querySelector("button")!.focus();
      await rtlView.keys("Alt+ArrowLeft");
      expect(rtlView.state.items).toEqual(["b", "a", "c"]);
      await rtlView.keys("Alt+ArrowRight");
      expect(rtlView.state.items).toEqual(["a", "b", "c"]);
    } finally {
      rtlView.unmount();
      document.documentElement.dir = "";
    }
  });

  test("checkServer renders all kebab-case slots without browser globals", () => {
    const html = checkServer(tabDock, { defaultItems: ["a", "b"] }, DOCK_MARKUP);
    expect(html).toContain('data-slot="tab-dock"');
    expect(html).toContain('data-slot="tab-dock-strip"');
    expect(html).toContain('data-slot="tab-dock-tab"');
    expect(html).toContain('data-slot="tab-dock-drawer-trigger"');
    expect(html).toContain('data-slot="tab-dock-drawer"');
    expect(html).toContain('data-slot="tab-dock-row"');
    expect(html).toContain('data-slot="tab-dock-trash"');
  });

  const agent = createAgent();

  test("agent bridge discovers TabDock and runs move, moveTo, close, and cancel", async () => {
    function DemoDock() {
      const [items, setItems] = useState(["a", "b", "c"]);
      return (
        <TabDock aria-label="Workspace tab dock" items={items} onItemsChange={setItems}>
          <TabDockDrawerTrigger>
            <span>Drawer</span>
          </TabDockDrawerTrigger>
          <TabDockStrip>
            {items.map((id) => (
              <TabDockTab key={id} value={id}>
                <span>{id}</span>
              </TabDockTab>
            ))}
          </TabDockStrip>
          <TabDockDrawer>
            {items.map((id) => (
              <TabDockRow key={id} value={id}>
                <span>{id}</span>
              </TabDockRow>
            ))}
          </TabDockDrawer>
          <TabDockTrash>
            <span>Trash</span>
          </TabDockTrash>
          <output data-testid="order">{items.join(",")}</output>
        </TabDock>
      );
    }

    render(<DemoDock />);
    await act(settle);

    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }
    const dock = components.find((entry) => entry.label === "Workspace tab dock");
    expect(dock?.actions).toEqual(expect.arrayContaining(["move", "moveTo", "close", "cancel"]));

    const run = (action: string, args: unknown[]) =>
      agent.act({ steps: [{ ref: "Workspace tab dock", action, args }] });

    const moveRes = await run("move", ["a", 1]);
    expect(moveRes.ok, moveRes.error?.message).toBe(true);
    expect(screen.getByTestId("order").textContent).toBe("b,a,c");

    const moveToRes = await run("moveTo", ["c", "b", "before"]);
    expect(moveToRes.ok, moveToRes.error?.message).toBe(true);
    expect(screen.getByTestId("order").textContent).toBe("c,b,a");

    const closeRes = await run("close", ["b"]);
    expect(closeRes.ok, closeRes.error?.message).toBe(true);
    expect(screen.getByTestId("order").textContent).toBe("c,a");

    const cancelRes = await run("cancel", []);
    expect(cancelRes.ok, cancelRes.error?.message).toBe(true);
  });
});
