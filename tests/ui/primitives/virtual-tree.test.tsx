import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { checkDirection, checkPattern, checkServer, mount, settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useMemo, useState } from "react";
import { describe, expect, test, vi } from "vite-plus/test";
import {
  VIRTUAL_TREE_ROOT,
  virtualTree,
  type VirtualTreeRow,
} from "../../../apps/desktop/src/renderer/primitives/virtual-tree.ts";
import {
  useVirtualTreeController,
  VirtualTree,
  VirtualTreeItem,
  VirtualTreeSpacer,
  VirtualTreeViewport,
} from "../../../apps/desktop/src/renderer/primitives/virtual-tree-react.tsx";

const agent = createAgent();

const SMALL_ROWS: VirtualTreeRow[] = [
  { key: "docs", label: "docs", level: 1, expandable: true, setSize: 2, posInSet: 1 },
  { key: "docs/a.md", label: "a.md", level: 2, setSize: 2, posInSet: 1 },
  { key: "docs/b.md", label: "b.md", level: 2, setSize: 2, posInSet: 2 },
  { key: "readme.md", label: "readme.md", level: 1, setSize: 2, posInSet: 2 },
];

const SMALL_MARKUP = `<root aria-label="Project files">
  <viewport>
    <spacer>
      <item value="docs">docs</item>
      <item value="docs/a.md">a.md</item>
      <item value="docs/b.md">b.md</item>
      <item value="readme.md">readme.md</item>
    </spacer>
  </viewport>
</root>`;

function mockViewportMetrics(el: HTMLElement, getHeight: () => number) {
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: getHeight,
  });
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => {
      const h = getHeight();
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        width: h > 0 ? 280 : 0,
        height: h,
        right: h > 0 ? 280 : 0,
        bottom: h,
        toJSON: () => ({}),
      };
    },
  });
}

describe("virtualTree primitive contracts", () => {
  test("passes WAI-ARIA tree pattern check on a small fully-rendered tree", async () => {
    const view = mount(
      virtualTree,
      {
        rows: SMALL_ROWS,
        defaultExpanded: ["docs"],
        defaultSelected: "docs/a.md",
      },
      SMALL_MARKUP,
    );
    try {
      await checkPattern(view.root, "tree");
    } finally {
      view.unmount();
    }
  });

  test("renders deterministically on the server with a bounded SSR window", () => {
    const html = checkServer(
      virtualTree,
      {
        rows: SMALL_ROWS,
        defaultExpanded: ["docs"],
        defaultSelected: "readme.md",
      },
      SMALL_MARKUP,
    );
    expect(html).toContain('role="tree"');
    expect(html).toContain('role="treeitem"');

    const manyRows: VirtualTreeRow[] = Array.from({ length: 500 }, (_, i) => ({
      key: `file-${i}`,
      label: `file-${i}.txt`,
      level: 1,
      setSize: 500,
      posInSet: i + 1,
    }));
    const instance = virtualTree({ id: "ssr-test", rows: manyRows, ssrCount: 25 });
    const items = instance.api.visibleItems(instance.get());
    expect(items).toHaveLength(25);
    expect(items[0]?.key).toBe("file-0");
    expect(items[24]?.key).toBe("file-24");
    instance.destroy();
  });

  test("reverses ArrowLeft and ArrowRight in RTL", async () => {
    await checkDirection(
      virtualTree,
      {
        rows: SMALL_ROWS,
        defaultExpanded: [],
      },
      SMALL_MARKUP,
    );
  });

  test("supports ArrowRight expand/enter child, ArrowLeft collapse/parent, typeahead, and placeholder rows", async () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const onActivate = vi.fn();
    const rows: VirtualTreeRow[] = [
      { key: "alpha", label: "alpha", level: 1, expandable: true, setSize: 3, posInSet: 1 },
      { key: "alpha/", label: "Loading…", level: 2, placeholder: true, setSize: 2, posInSet: 1 },
      { key: "alpha/notes.md", label: "notes.md", level: 2, setSize: 2, posInSet: 2 },
      {
        key: "broken/",
        label: "Could not read this folder. Select to retry.",
        level: 1,
        placeholder: true,
        disabled: false,
        setSize: 3,
        posInSet: 2,
      },
      { key: "zebra.txt", label: "zebra.txt", level: 1, setSize: 3, posInSet: 3 },
    ];
    const markup = `<root aria-label="Files">
      <viewport>
        <spacer>
          <item value="alpha">alpha</item>
          <item value="alpha/">Loading…</item>
          <item value="alpha/notes.md">notes.md</item>
          <item value="broken/">Could not read this folder. Select to retry.</item>
          <item value="zebra.txt">zebra.txt</item>
        </spacer>
      </viewport>
    </root>`;

    const view = mount(
      virtualTree,
      {
        rows,
        defaultExpanded: [],
        onToggle,
        onSelect,
        onActivate,
      },
      markup,
    );
    try {
      await view.keys("Tab");
      expect(document.activeElement).toBe(view.part("item", "alpha"));
      expect(view.part("item", "alpha")?.getAttribute("aria-expanded")).toBe("false");

      // ArrowRight on collapsed branch expands it.
      await view.keys("ArrowRight");
      expect(onToggle).toHaveBeenLastCalledWith(
        "alpha",
        true,
        expect.objectContaining({ reason: "list-navigation" }),
      );
      expect(view.part("item", "alpha")?.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(view.part("item", "alpha"));

      // ArrowRight on expanded branch skips non-interactive placeholder and lands on first navigable child.
      await view.keys("ArrowRight");
      expect(document.activeElement).toBe(view.part("item", "alpha/notes.md"));

      // ArrowLeft on child returns to parent branch.
      await view.keys("ArrowLeft");
      expect(document.activeElement).toBe(view.part("item", "alpha"));

      // ArrowDown from expanded branch skips the loading placeholder and lands on notes.md.
      await view.keys("ArrowDown");
      expect(document.activeElement).toBe(view.part("item", "alpha/notes.md"));

      // ArrowDown lands on interactive failed placeholder (disabled: false), Enter activates retry without selecting.
      await view.keys("ArrowDown");
      expect(document.activeElement).toBe(view.part("item", "broken/"));
      await view.keys("Enter");
      expect(onActivate).toHaveBeenLastCalledWith(
        "broken/",
        expect.objectContaining({ reason: "item-press" }),
      );
      expect(onSelect).not.toHaveBeenCalled();

      // Typeahead jumps directly to zebra.txt, and Space selects it.
      await view.keys("z");
      expect(document.activeElement).toBe(view.part("item", "zebra.txt"));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 600));
      });
      await view.keys(" ");
      expect(view.state.selected).toBe("zebra.txt");
      expect(onSelect).toHaveBeenLastCalledWith(
        "zebra.txt",
        expect.objectContaining({ reason: "item-press" }),
      );

      // ArrowLeft on expanded branch collapses it.
      await view.keys("Home");
      expect(document.activeElement).toBe(view.part("item", "alpha"));
      await view.keys("ArrowLeft");
      expect(view.part("item", "alpha")?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      view.unmount();
    }
  });
});

describe("virtualTree 50,000-row virtualization, focus retention, hidden reveal, live drop target, and agent", () => {
  test("renders only a small DOM window at 50,000 rows and never drops focus to document.body on Home/End/PageDown/PageUp", async () => {
    const TOTAL = 50_000;
    const rows: VirtualTreeRow[] = Array.from({ length: TOTAL }, (_, i) => ({
      key: `row-${i}`,
      label: `file-${String(i).padStart(5, "0")}.ts`,
      level: 1,
      setSize: TOTAL,
      posInSet: i + 1,
    }));

    let viewportHeight = 260; // 10 visible rows at 26px each
    const resizeCallbacks: ResizeObserverCallback[] = [];
    const OriginalRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    try {
      let viewportNode: HTMLDivElement | null = null;
      const bodyFocusDrops: string[] = [];

      function LargeTree() {
        const controller = useVirtualTreeController();
        const [selected, setSelected] = useState<string | null>("row-0");
        return (
          <VirtualTree
            aria-label="Huge folder"
            rows={rows}
            rowHeight={26}
            overscan={6}
            selected={selected}
            onSelect={(key) => setSelected(key)}
            controller={controller}
          >
            <VirtualTreeViewport
              ref={(el) => {
                viewportNode = el;
                if (el) mockViewportMetrics(el, () => viewportHeight);
              }}
              style={{ height: 260, overflow: "auto" }}
            >
              {({ items }) => (
                <VirtualTreeSpacer>
                  {items.map((item) => {
                    const row = rows[item.index]!;
                    return (
                      <VirtualTreeItem
                        key={item.key}
                        value={item.key}
                        index={item.index}
                        start={item.start}
                      >
                        {row.label}
                      </VirtualTreeItem>
                    );
                  })}
                </VirtualTreeSpacer>
              )}
            </VirtualTreeViewport>
          </VirtualTree>
        );
      }

      render(<LargeTree />);
      // Trigger ResizeObserver so virtualizer reads mocked 260px height.
      await act(async () => {
        for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
        await settle();
      });

      const initialItems = screen.getAllByRole("treeitem");
      expect(initialItems.length).toBeGreaterThan(10);
      expect(initialItems.length).toBeLessThan(40);

      const firstItem = screen.getByRole("treeitem", { name: "file-00000.ts" });
      act(() => {
        firstItem.focus();
      });
      expect(document.activeElement).toBe(firstItem);

      const pressAndAssertFocus = async (key: string) => {
        const activeBefore = document.activeElement as HTMLElement;
        expect(activeBefore).not.toBe(document.body);
        await act(async () => {
          fireEvent.keyDown(activeBefore, { key });
          await settle();
        });
        if (document.activeElement === document.body) {
          bodyFocusDrops.push(`dropped after ${key}`);
        }
        expect(document.activeElement).not.toBe(document.body);
        expect(document.activeElement?.getAttribute("role")).toBe("treeitem");
      };

      // End -> row 49999
      await pressAndAssertFocus("End");
      expect(document.activeElement?.textContent).toBe("file-49999.ts");
      expect(screen.getAllByRole("treeitem").length).toBeLessThan(45);

      // PageUp -> ~row 49989
      await pressAndAssertFocus("PageUp");
      expect(document.activeElement?.textContent).toBe("file-49989.ts");

      // Home -> row 0
      await pressAndAssertFocus("Home");
      expect(document.activeElement?.textContent).toBe("file-00000.ts");

      // PageDown -> ~row 10
      await pressAndAssertFocus("PageDown");
      expect(document.activeElement?.textContent).toBe("file-00010.ts");

      // Scrolling far away from the focused row must keep it mounted so focus never drops to document.body.
      const focusedBeforeScroll = document.activeElement as HTMLElement;
      await act(async () => {
        viewportNode!.scrollTop = 25_000 * 26;
        fireEvent.scroll(viewportNode!);
        await settle();
      });
      expect(focusedBeforeScroll.isConnected).toBe(true);
      expect(document.activeElement).toBe(focusedBeforeScroll);
      expect(document.activeElement).not.toBe(document.body);

      expect(bodyFocusDrops).toEqual([]);
      expect(viewportNode).toBeTruthy();

      // Agent snapshot must stay bounded even with 50,000 rows.
      const snapshot = agent
        .snapshot()
        .filter((entry) => !entry.offPage && entry.label === "Huge folder");
      expect(snapshot).toHaveLength(1);
      expect(snapshot[0]?.items?.length ?? 0).toBeLessThan(60);
    } finally {
      globalThis.ResizeObserver = OriginalRO;
    }
  });

  test("defers reveal(key) while container height is 0x0 and flushes when ResizeObserver measures non-zero", async () => {
    const rows: VirtualTreeRow[] = Array.from({ length: 200 }, (_, i) => ({
      key: `item-${i}`,
      label: `item-${i}.ts`,
      level: 1,
      setSize: 200,
      posInSet: i + 1,
    }));

    let viewportHeight = 0;
    const resizeCallbacks: ResizeObserverCallback[] = [];
    const OriginalRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    try {
      let viewportNode: HTMLDivElement | null = null;
      let ctrlRef: ReturnType<typeof useVirtualTreeController> | null = null;

      function HiddenTabTree() {
        const controller = useVirtualTreeController();
        ctrlRef = controller;
        return (
          <VirtualTree aria-label="Hidden tree" rows={rows} rowHeight={26} controller={controller}>
            <VirtualTreeViewport
              ref={(el) => {
                viewportNode = el;
                if (el) mockViewportMetrics(el, () => viewportHeight);
              }}
            >
              {({ items }) => (
                <VirtualTreeSpacer>
                  {items.map((item) => (
                    <VirtualTreeItem
                      key={item.key}
                      value={item.key}
                      index={item.index}
                      start={item.start}
                    >
                      {rows[item.index]!.label}
                    </VirtualTreeItem>
                  ))}
                </VirtualTreeSpacer>
              )}
            </VirtualTreeViewport>
          </VirtualTree>
        );
      }

      render(<HiddenTabTree />);
      expect(viewportNode!.scrollTop).toBe(0);

      // Reveal while hidden (0x0) must defer and not scroll yet.
      let revealedNow: boolean | string = true;
      act(() => {
        revealedNow = ctrlRef!.reveal("item-150");
      });
      expect(revealedNow).toBe("item-150 scrolls into view once the tree shows it.");
      expect(viewportNode!.scrollTop).toBe(0);

      // Tab becomes visible -> ResizeObserver fires with 260px height -> pending reveal flushes.
      viewportHeight = 260;
      await act(async () => {
        for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
        await settle();
      });

      expect(viewportNode!.scrollTop).toBeGreaterThan(3000);
      expect(screen.getByRole("treeitem", { name: "item-150.ts" })).toBeTruthy();
    } finally {
      globalThis.ResizeObserver = OriginalRO;
    }
  });

  test("setDropTarget updates data-drop-target and data-drop-root live without re-rendering rows", async () => {
    let rowRenders = 0;
    let ctrlRef: ReturnType<typeof useVirtualTreeController> | null = null;

    function DropTree() {
      const controller = useVirtualTreeController();
      ctrlRef = controller;
      const rows = useMemo<VirtualTreeRow[]>(
        () => [
          { key: "src", label: "src", level: 1, expandable: true, expanded: false },
          { key: "root", label: "root", level: 1, expandable: true, expanded: false },
          { key: "package.json", label: "package.json", level: 1 },
        ],
        [],
      );
      return (
        <VirtualTree aria-label="Drop tree" rows={rows} controller={controller}>
          <VirtualTreeViewport>
            <VirtualTreeSpacer>
              {rows.map((row, index) => {
                rowRenders++;
                return (
                  <VirtualTreeItem key={row.key} value={row.key} index={index} start={index * 26}>
                    {row.label}
                  </VirtualTreeItem>
                );
              })}
            </VirtualTreeSpacer>
          </VirtualTreeViewport>
        </VirtualTree>
      );
    }

    render(<DropTree />);
    const rendersBefore = rowRenders;
    const root = screen.getByRole("tree", { name: "Drop tree" });
    const srcRow = screen.getByRole("treeitem", { name: "src" });
    const rootNamedRow = screen.getByRole("treeitem", { name: "root" });

    act(() => {
      ctrlRef!.setDropTarget("src");
    });
    expect(srcRow.hasAttribute("data-drop-target")).toBe(true);
    expect(rootNamedRow.hasAttribute("data-drop-target")).toBe(false);
    expect(root.hasAttribute("data-drop-root")).toBe(false);

    act(() => {
      ctrlRef!.setDropTarget(VIRTUAL_TREE_ROOT);
    });
    expect(srcRow.hasAttribute("data-drop-target")).toBe(false);
    expect(rootNamedRow.hasAttribute("data-drop-target")).toBe(false);
    expect(root.hasAttribute("data-drop-root")).toBe(true);

    act(() => {
      ctrlRef!.setDropTarget(null);
    });
    expect(srcRow.hasAttribute("data-drop-target")).toBe(false);
    expect(rootNamedRow.hasAttribute("data-drop-target")).toBe(false);
    expect(root.hasAttribute("data-drop-root")).toBe(false);
    expect(rowRenders).toBe(rendersBefore);
  });

  test("createAgent can expand, collapse, select, focus, and reveal via agent actions", async () => {
    const user = userEvent.setup();
    function AgentTree() {
      const [expanded, setExpanded] = useState<string[]>([]);
      const [selected, setSelected] = useState<string | null>(null);
      const rows = useMemo<VirtualTreeRow[]>(() => {
        const list: VirtualTreeRow[] = [
          {
            key: "docs",
            label: "docs",
            level: 1,
            expandable: true,
            expanded: expanded.includes("docs"),
            setSize: 2,
            posInSet: 1,
          },
        ];
        if (expanded.includes("docs")) {
          list.push({ key: "docs/guide.md", label: "guide.md", level: 2, setSize: 1, posInSet: 1 });
        }
        list.push({ key: "index.ts", label: "index.ts", level: 1, setSize: 2, posInSet: 2 });
        return list;
      }, [expanded]);

      return (
        <VirtualTree
          aria-label="Agent file tree"
          rows={rows}
          selected={selected}
          onSelect={(key) => setSelected(key)}
          onToggle={(key, open) =>
            setExpanded((cur) => (open ? [...cur, key] : cur.filter((entry) => entry !== key)))
          }
        >
          <VirtualTreeViewport>
            {({ items }) => (
              <VirtualTreeSpacer>
                {items.map((item) => (
                  <VirtualTreeItem
                    key={item.key}
                    value={item.key}
                    index={item.index}
                    start={item.start}
                  >
                    {rows[item.index]!.label}
                  </VirtualTreeItem>
                ))}
              </VirtualTreeSpacer>
            )}
          </VirtualTreeViewport>
        </VirtualTree>
      );
    }

    render(<AgentTree />);
    const snap = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.label === "Agent file tree");
    expect(snap).toHaveLength(1);
    expect(snap[0]?.actions).toEqual(
      expect.arrayContaining(["focus", "select", "expand", "collapse", "reveal"]),
    );

    const expandedRes = await agent.act({
      steps: [{ ref: "Agent file tree", action: "expand", args: ["docs"] }],
    });
    expect(expandedRes.ok, expandedRes.error?.message).toBe(true);
    expect(screen.getByRole("treeitem", { name: "guide.md" })).toBeTruthy();

    const selectedRes = await agent.act({
      steps: [{ ref: "Agent file tree", action: "select", args: ["docs/guide.md"] }],
    });
    expect(selectedRes.ok, selectedRes.error?.message).toBe(true);
    expect(screen.getByRole("treeitem", { name: "guide.md" }).getAttribute("aria-selected")).toBe(
      "true",
    );

    const collapsedRes = await agent.act({
      steps: [{ ref: "Agent file tree", action: "collapse", args: ["docs"] }],
    });
    expect(collapsedRes.ok, collapsedRes.error?.message).toBe(true);
    expect(screen.queryByRole("treeitem", { name: "guide.md" })).toBeNull();

    const focusedRes = await agent.act({
      steps: [
        { ref: "Agent file tree", action: "focus", args: ["index.ts"] },
        { ref: "Agent file tree", action: "reveal", args: ["docs"] },
      ],
    });
    expect(focusedRes.ok, focusedRes.error?.message).toBe(true);

    // Pointer click on index.ts also selects it.
    await user.click(screen.getByRole("treeitem", { name: "index.ts" }));
    expect(screen.getByRole("treeitem", { name: "index.ts" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  test("selects narrows item re-renders to the 2 affected rows when focus or selection moves", async () => {
    const renders = new Map<string, number>();
    const rows: VirtualTreeRow[] = ["a", "b", "c", "d", "e"].map((k, i) => ({
      key: k,
      label: `file-${k}.ts`,
      level: 1,
      setSize: 5,
      posInSet: i + 1,
    }));

    function NarrowTree() {
      return (
        <VirtualTree aria-label="Narrow tree" rows={rows} defaultSelected="a">
          <VirtualTreeViewport>
            <VirtualTreeSpacer>
              {rows.map((row, index) => (
                <VirtualTreeItem key={row.key} value={row.key} index={index} start={index * 26}>
                  {(state) => {
                    renders.set(row.key, (renders.get(row.key) ?? 0) + 1);
                    return (
                      <span>
                        {row.label}
                        {state.focused ? "*" : ""}
                      </span>
                    );
                  }}
                </VirtualTreeItem>
              ))}
            </VirtualTreeSpacer>
          </VirtualTreeViewport>
        </VirtualTree>
      );
    }

    render(<NarrowTree />);
    const itemA = screen.getByRole("treeitem", { name: /file-a\.ts/ });
    act(() => {
      itemA.focus();
    });
    const before = new Map(renders);

    await act(async () => {
      fireEvent.keyDown(itemA, { key: "ArrowDown" });
      await settle();
    });

    // Only rows "a" and "b" should have re-rendered; "c", "d", "e" stay untouched.
    expect(renders.get("a")).toBeGreaterThan(before.get("a")!);
    expect(renders.get("b")).toBeGreaterThan(before.get("b")!);
    expect(renders.get("c")).toBe(before.get("c"));
    expect(renders.get("d")).toBe(before.get("d"));
    expect(renders.get("e")).toBe(before.get("e"));
  });

  test("ignores tree navigation keys when focus is inside a nested text input (inline rename)", async () => {
    const onSelect = vi.fn();
    const rows: VirtualTreeRow[] = [
      { key: "a", label: "alpha.ts", level: 1, setSize: 2, posInSet: 1 },
      { key: "b", label: "beta.ts", level: 1, setSize: 2, posInSet: 2 },
    ];

    render(
      <VirtualTree aria-label="Rename tree" rows={rows} onSelect={onSelect}>
        <VirtualTreeViewport>
          <VirtualTreeSpacer>
            {rows.map((row, index) => (
              <VirtualTreeItem key={row.key} value={row.key} index={index} start={index * 26}>
                {row.key === "a" ? (
                  <input aria-label="Rename alpha.ts" defaultValue="alpha.ts" />
                ) : (
                  row.label
                )}
              </VirtualTreeItem>
            ))}
          </VirtualTreeSpacer>
        </VirtualTreeViewport>
      </VirtualTree>,
    );

    const input = screen.getByRole("textbox", { name: "Rename alpha.ts" });
    act(() => {
      input.focus();
    });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "End" });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "b" });
    expect(document.activeElement).toBe(input);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
