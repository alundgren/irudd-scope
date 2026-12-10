import { act, render } from "@testing-library/react";
import { checkServer, mount, settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { describe, expect, test, vi } from "vite-plus/test";
import {
  anchorConnect,
  type AnchorEndpoint,
  type AnchorPoint,
} from "../../../apps/desktop/src/renderer/primitives/anchor-connect.ts";
import {
  AnchorConnect,
  AnchorConnectEdgeStrip,
  AnchorConnectEndpointHandle,
  AnchorConnectNode,
  AnchorConnectPreview,
} from "../../../apps/desktop/src/renderer/primitives/anchor-connect-react.tsx";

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

type Box = { x: number; y: number; w: number; h: number };
const BOXES: Record<string, Box> = {
  a: { x: 0, y: 0, w: 100, h: 80 },
  b: { x: 200, y: 0, w: 100, h: 80 },
  c: { x: 200, y: 160, w: 100, h: 80 },
};

function anchorPoint(ep: AnchorEndpoint): AnchorPoint {
  const box = BOXES[ep.boxId];
  return box ? { x: box.x + ep.rx * box.w, y: box.y + ep.ry * box.h } : { x: 0, y: 0 };
}

function resolveTarget(point: AnchorPoint): AnchorEndpoint | null {
  for (const [boxId, box] of Object.entries(BOXES)) {
    if (
      point.x >= box.x - 10 &&
      point.x <= box.x + box.w + 10 &&
      point.y >= box.y - 10 &&
      point.y <= box.y + box.h + 10
    ) {
      const rx = Math.max(0, Math.min(1, (point.x - box.x) / box.w));
      const ry = Math.max(0, Math.min(1, (point.y - box.y) / box.h));
      return { boxId, rx, ry, x: box.x + rx * box.w, y: box.y + ry * box.h };
    }
  }
  return null;
}

const MARKUP = `<root aria-label="Diagram">
  <node value="a" aria-label="Box A">Box A<edge-strip id="a-e" box="a" rx="1" ry="0.5"></edge-strip></node>
  <node value="b" aria-label="Box B">Box B<edge-strip id="b-w" box="b" rx="0" ry="0.5"></edge-strip></node>
  <node value="c" aria-label="Box C">Box C</node>
  <endpoint-handle id="c1-to" connector="c1" end="to" fixedBox="a" fixedRx="1" fixedRy="0.5" aria-label="Reattach end"></endpoint-handle>
  <endpoint-handle id="c1-from" connector="c1" end="from" fixedBox="b" fixedRx="0" fixedRy="0.5" aria-label="Reattach start"></endpoint-handle>
  <preview></preview>
</root>`;

describe("anchorConnect pointer drag, empty-space creation, tap mode, and reattach", () => {
  test("drag from edge strip snaps onto continuous (boxId, rx, ry) anchor and connects", async () => {
    const onConnect = vi.fn();
    const view = mount(
      anchorConnect,
      {
        anchorPoint,
        resolveTarget,
        onConnect,
        label: (id) => `Box ${id.toUpperCase()}`,
      },
      MARKUP,
    );
    try {
      const strip = view.part("edge-strip", "a-e")!;
      const nodeA = view.part("node", "a")!;
      const nodeB = view.part("node", "b")!;
      const nodeC = view.part("node", "c")!;
      const preview = view.part("preview")!;
      expect(preview.hasAttribute("hidden")).toBe(true);

      strip.dispatchEvent(pointerEvent("pointerdown", 100, 40));
      document.dispatchEvent(pointerEvent("pointermove", 200, 60));
      await view.settle();

      expect(view.state.draft).toMatchObject({
        mode: "drag",
        from: { boxId: "a", rx: 1, ry: 0.5 },
        to: { boxId: "b", rx: 0, ry: 0.75 },
        createBox: false,
      });
      expect(nodeA.getAttribute("data-connect")).toBe("source");
      expect(nodeB.getAttribute("data-connect")).toBe("target");
      expect(nodeC.getAttribute("data-connect")).toBe("candidate");
      expect(preview.hasAttribute("hidden")).toBe(false);
      expect(preview.getAttribute("data-mode")).toBe("drag");
      expect(preview.hasAttribute("data-has-target")).toBe(true);

      document.dispatchEvent(pointerEvent("pointerup", 200, 60));
      await view.settle();

      expect(view.state.draft).toBeNull();
      expect(preview.hasAttribute("hidden")).toBe(true);
      expect(nodeA.getAttribute("data-connect")).toBeNull();
      expect(onConnect).toHaveBeenCalledTimes(1);
      expect(onConnect).toHaveBeenCalledWith(
        expect.objectContaining({ boxId: "a", rx: 1, ry: 0.5 }),
        expect.objectContaining({ boxId: "b", rx: 0, ry: 0.75 }),
        expect.objectContaining({ reason: "drag" }),
      );
    } finally {
      view.unmount();
    }
  });

  test("drag to empty space creates a connected box past createDistance and cancels below it", async () => {
    const onConnect = vi.fn();
    const onCreateConnectedBox = vi.fn();
    const view = mount(
      anchorConnect,
      {
        anchorPoint,
        resolveTarget,
        createDistance: 30,
        onConnect,
        onCreateConnectedBox,
      },
      MARKUP,
    );
    try {
      const strip = view.part("edge-strip", "a-e")!;
      const preview = view.part("preview")!;

      strip.dispatchEvent(pointerEvent("pointerdown", 100, 40));
      document.dispatchEvent(pointerEvent("pointermove", 115, 40));
      await view.settle();
      expect(view.state.draft?.createBox).toBe(false);
      expect(preview.hasAttribute("data-create-box")).toBe(false);

      document.dispatchEvent(pointerEvent("pointerup", 115, 40));
      await view.settle();
      expect(onConnect).not.toHaveBeenCalled();
      expect(onCreateConnectedBox).not.toHaveBeenCalled();

      strip.dispatchEvent(pointerEvent("pointerdown", 100, 40));
      document.dispatchEvent(pointerEvent("pointermove", 150, 120));
      await view.settle();
      expect(view.state.draft?.createBox).toBe(true);
      expect(preview.hasAttribute("data-create-box")).toBe(true);

      document.dispatchEvent(pointerEvent("pointerup", 150, 120));
      await view.settle();
      expect(onConnect).not.toHaveBeenCalled();
      expect(onCreateConnectedBox).toHaveBeenCalledTimes(1);
      expect(onCreateConnectedBox).toHaveBeenCalledWith(
        expect.objectContaining({ boxId: "a", rx: 1, ry: 0.5 }),
        { x: 150, y: 120 },
        expect.objectContaining({ reason: "drag" }),
      );
    } finally {
      view.unmount();
    }
  });

  test("tap on edge strip enters click-then-click mode; clicking another box connects and Escape cancels", async () => {
    const onConnect = vi.fn();
    const view = mount(anchorConnect, { anchorPoint, resolveTarget, onConnect }, MARKUP);
    try {
      const strip = view.part("edge-strip", "a-e")!;
      const nodeB = view.part("node", "b")!;

      strip.dispatchEvent(pointerEvent("pointerdown", 100, 40));
      document.dispatchEvent(pointerEvent("pointerup", 101, 40));
      strip.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      await view.settle();

      expect(view.state.draft).toMatchObject({
        mode: "click",
        from: { boxId: "a", rx: 1, ry: 0.5 },
        to: null,
      });
      expect(view.root.getAttribute("data-connecting")).toBe("click");

      document.dispatchEvent(pointerEvent("pointermove", 200, 20));
      await view.settle();
      expect(view.state.draft?.to).toMatchObject({ boxId: "b", rx: 0, ry: 0.25 });

      nodeB.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 200, clientY: 20 }),
      );
      await view.settle();

      expect(view.state.draft).toBeNull();
      expect(onConnect).toHaveBeenCalledTimes(1);
      expect(onConnect).toHaveBeenCalledWith(
        expect.objectContaining({ boxId: "a", rx: 1, ry: 0.5 }),
        expect.objectContaining({ boxId: "b", rx: 0, ry: 0.25 }),
        expect.objectContaining({ reason: "click" }),
      );

      onConnect.mockClear();
      strip.dispatchEvent(pointerEvent("pointerdown", 100, 40));
      document.dispatchEvent(pointerEvent("pointerup", 100, 40));
      await view.settle();
      expect(view.state.draft?.mode).toBe("click");

      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await view.settle();
      expect(view.state.draft).toBeNull();
      expect(onConnect).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  test("endpoint re-attach moves either end onto another box and cancels on Escape or invalid drop", async () => {
    const onReattach = vi.fn();
    const view = mount(
      anchorConnect,
      { anchorPoint, resolveTarget, canConnect: () => true, onReattach },
      MARKUP,
    );
    try {
      const toHandle = view.part("endpoint-handle", "c1-to")!;
      toHandle.dispatchEvent(pointerEvent("pointerdown", 200, 40));
      document.dispatchEvent(pointerEvent("pointermove", 250, 160));
      await view.settle();

      expect(view.state.draft).toMatchObject({
        mode: "reattach",
        connectorId: "c1",
        end: "to",
        to: { boxId: "c", rx: 0.5, ry: 0 },
      });

      document.dispatchEvent(pointerEvent("pointerup", 250, 160));
      await view.settle();

      expect(onReattach).toHaveBeenCalledTimes(1);
      expect(onReattach).toHaveBeenCalledWith(
        "c1",
        "to",
        expect.objectContaining({ boxId: "c", rx: 0.5, ry: 0 }),
        expect.objectContaining({ reason: "reattach" }),
      );

      onReattach.mockClear();
      toHandle.dispatchEvent(pointerEvent("pointerdown", 250, 160));
      document.dispatchEvent(pointerEvent("pointermove", 50, 40));
      await view.settle();
      expect(view.state.draft?.to).toBeNull();
      document.dispatchEvent(pointerEvent("pointerup", 50, 40));
      await view.settle();
      expect(onReattach).not.toHaveBeenCalled();

      const fromHandle = view.part("endpoint-handle", "c1-from")!;
      fromHandle.dispatchEvent(pointerEvent("pointerdown", 100, 40));
      document.dispatchEvent(pointerEvent("pointermove", 250, 160));
      await view.settle();
      expect(view.state.draft?.to?.boxId).toBe("c");

      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await view.settle();
      expect(view.state.draft).toBeNull();
      expect(onReattach).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });
});

describe("anchorConnect keyboard mode, announcements, server, and agent readiness", () => {
  const agent = createAgent();

  test("keyboard mode cycles candidates with arrows, commits on Enter, cancels on Escape/Tab, and announces", async () => {
    const onConnect = vi.fn();
    const view = mount(
      anchorConnect,
      {
        anchorPoint,
        onConnect,
        label: (id) => `Box ${id.toUpperCase()}`,
      },
      MARKUP,
    );
    try {
      expect(view.api.start({ boxId: "a", rx: 1, ry: 0.5 })).toBe(true);
      expect(view.state.draft?.mode).toBe("keyboard");
      expect(view.announced.at(-1)).toContain("Connecting from Box A");

      view.part("node", "a")!.focus();
      await view.keys("ArrowRight");
      expect(view.state.draft?.to?.boxId).toBe("b");
      expect(view.announced.at(-1)).toContain("To Box B");

      await view.keys("ArrowRight");
      expect(view.state.draft?.to?.boxId).toBe("c");
      expect(view.announced.at(-1)).toContain("To Box C");

      await view.keys("ArrowLeft");
      expect(view.state.draft?.to?.boxId).toBe("b");

      await view.keys("Enter");
      expect(view.state.draft).toBeNull();
      expect(onConnect).toHaveBeenCalledWith(
        expect.objectContaining({ boxId: "a", rx: 1, ry: 0.5 }),
        expect.objectContaining({ boxId: "b" }),
        expect.objectContaining({ reason: "connect-key" }),
      );
      expect(view.announced.at(-1)).toContain("Connected Box A to Box B");

      expect(view.api.start("a")).toBe(true);
      await view.keys("Escape");
      expect(view.state.draft).toBeNull();
      expect(view.announced.at(-1)).toContain("canceled");

      expect(view.api.start("a")).toBe(true);
      await view.keys("Tab");
      expect(view.state.draft).toBeNull();
    } finally {
      view.unmount();
    }
  });

  test("checkServer renders anchor-connect parts without browser globals", () => {
    const html = checkServer(anchorConnect, { anchorPoint }, MARKUP);
    expect(html).toContain('data-slot="anchor-connect"');
    expect(html).toContain('data-slot="anchor-connect-node"');
    expect(html).toContain('data-slot="anchor-connect-edge-strip"');
    expect(html).toContain('data-slot="anchor-connect-endpoint-handle"');
  });

  test("an agent discovers AnchorConnect and invokes start, target, commit, and cancel", async () => {
    const onConnect = vi.fn();
    render(
      <AnchorConnect
        aria-label="Diagram connectors"
        candidates={["a", "b", "c"]}
        anchorPoint={anchorPoint}
        onConnect={onConnect}
      >
        <AnchorConnectNode value="a" aria-label="Box A">
          Box A
          <AnchorConnectEdgeStrip id="a-e" box="a" rx={1} ry={0.5} />
        </AnchorConnectNode>
        <AnchorConnectNode value="b" aria-label="Box B">
          Box B
        </AnchorConnectNode>
        <AnchorConnectNode value="c" aria-label="Box C">
          Box C
        </AnchorConnectNode>
        <AnchorConnectEndpointHandle
          id="c1-to"
          connector="c1"
          end="to"
          fixedBox="a"
          fixedRx={1}
          fixedRy={0.5}
          aria-label="Reattach c1 end"
        />
        <AnchorConnectPreview />
      </AnchorConnect>,
    );
    await act(settle);

    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }
    const entry = components.find((item) => item.label === "Diagram connectors");
    expect(entry?.actions).toEqual(expect.arrayContaining(["start", "target", "commit", "cancel"]));

    const run = (action: string, args: unknown[]) =>
      agent.act({ steps: [{ ref: "Diagram connectors", action, args }] });

    expect((await run("start", ["a"])).ok).toBe(true);
    expect((await run("target", ["c"])).ok).toBe(true);
    expect((await run("commit", [])).ok).toBe(true);
    expect(onConnect).toHaveBeenCalledWith(
      expect.objectContaining({ boxId: "a" }),
      expect.objectContaining({ boxId: "c" }),
      expect.anything(),
    );

    expect((await run("start", ["a"])).ok).toBe(true);
    expect((await run("cancel", [])).ok).toBe(true);
  });
});
