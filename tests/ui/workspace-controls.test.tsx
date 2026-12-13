import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useRef, useState } from "react";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { Artifact } from "@irudd-scope/protocol";
import type { Tab } from "../../apps/desktop/src/workspace/contract.ts";
import type { RetainedTab } from "../../apps/desktop/src/workspace/retention.ts";
import { EmptyTrash } from "../../apps/desktop/src/workspace/empty-trash.tsx";
import { WorkspaceSearch } from "../../apps/desktop/src/workspace/search.tsx";
import { TabBar } from "../../apps/desktop/src/workspace/tab-bar.tsx";

const StubIcon = ((props: Record<string, unknown>) => <svg {...props} />) as never;

let approveConfirm = false;
const agent = createAgent({
  allow: (step) => !step.confirm || approveConfirm,
});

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

const sampleArtifacts: Artifact[] = [
  {
    id: "art-1",
    title: "Architecture review",
    kind: "markdown",
    blob: "blob-1",
    fileName: "architecture.md",
    mediaType: "text/markdown",
    revision: 1,
    createdAt: "2026-12-09T09:00:00.000Z",
    updatedAt: "2026-12-09T10:00:00.000Z",
    size: 120,
    source: { repo: "irudd-scope" },
  },
  {
    id: "art-2",
    title: "Interactive preview",
    kind: "html",
    blob: "blob-2",
    fileName: "preview.html",
    mediaType: "text/html",
    revision: 2,
    createdAt: "2026-12-09T10:30:00.000Z",
    updatedAt: "2026-12-09T11:00:00.000Z",
    size: 400,
  },
];

beforeEach(() => {
  approveConfirm = false;
  Object.assign(window, {
    scope: {
      platform: "win32",
      trashSummary: vi.fn().mockResolvedValue({
        tabs: 1,
        notes: 0,
        snoozes: 0,
        canvases: 0,
        cards: 0,
        apps: 0,
        vfsFiles: 0,
      }),
      emptyTrash: vi.fn().mockResolvedValue(undefined),
    },
  });
});

describe("EmptyTrash", () => {
  test("expands, focuses slider, unlocks at 100, and gates agent confirmation", async () => {
    const user = userEvent.setup();
    const emptyTrash = vi.fn().mockResolvedValue(undefined);
    const trashSummary = vi.fn().mockResolvedValue({
      tabs: 1,
      notes: 0,
      snoozes: 0,
      canvases: 0,
      cards: 0,
      apps: 0,
      vfsFiles: 0,
    });
    Object.assign(window, { scope: { platform: "win32", emptyTrash, trashSummary } });

    render(<EmptyTrash entries={[{ id: "tab-1", trashedAt: Date.now() - 1000 }]} />);

    const expand = screen.getByRole("button", { name: /Empty Trashcan…/ });
    await user.click(expand);

    const slider = screen.getByRole("slider", { name: "Slide to enable emptying Trashcan" });
    expect(document.activeElement).toBe(slider);

    const confirm = screen.getByRole("button", { name: "Empty Trashcan" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    expect(confirm.getAttribute("data-agent-confirm")).toBe(
      "Permanently deletes all trashed tabs and drafts",
    );

    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }

    const slide = await agent.act({
      steps: [{ ref: "Slide to enable emptying Trashcan", action: "setValue", args: [100] }],
    });
    expect(slide.ok, slide.error?.message).toBe(true);
    expect(confirm.hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("Ready to empty Trashcan")).toBeTruthy();

    // Agent press on data-agent-confirm button is refused until approved.
    const pressConfirm = {
      steps: [{ ref: "Empty Trashcan", action: "press", args: [] }],
    };
    const refused = await agent.act(pressConfirm);
    expect(refused.ok).toBe(false);
    expect(emptyTrash).not.toHaveBeenCalled();

    approveConfirm = true;
    const approved = await agent.act(pressConfirm);
    expect(approved.ok, approved.error?.message).toBe(true);
    expect(emptyTrash).toHaveBeenCalledTimes(1);
  });

  test("displays local-only data counts for trashed entries before confirmation", async () => {
    const user = userEvent.setup();
    const trashSummary = vi.fn().mockResolvedValue({
      tabs: 4,
      notes: 2,
      snoozes: 1,
      canvases: 1,
      cards: 4,
      apps: 1,
      vfsFiles: 3,
    });
    Object.assign(window, {
      scope: {
        platform: "win32",
        trashSummary,
        emptyTrash: vi.fn().mockResolvedValue(undefined),
      },
    });
    const entries = [
      { id: "tab-1", trashedAt: 100 },
      { id: "tab-2", trashedAt: 200 },
      { id: "tab-3", trashedAt: 300 },
      { id: "tab-4", trashedAt: 400 },
    ];
    render(<EmptyTrash entries={entries} />);

    await user.click(screen.getByRole("button", { name: /Empty Trashcan…/ }));
    expect(trashSummary).toHaveBeenCalledWith(entries);
    expect(
      await screen.findByText(
        /Empty Trashcan and permanently delete 4 tabs\. Includes 1 app \(3 files\), 1 canvas \(4 cards\), 2 local notes, and 1 snooze\. Content and drafts cannot be recovered\./,
      ),
    ).toBeTruthy();
  });
});

describe("WorkspaceSearch", () => {
  test("filters actions, settings, and artifacts, supports Arrow/Enter/Escape, and works with createAgent", async () => {
    const user = userEvent.setup();
    const onFullscreen = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenArtifact = vi.fn();
    const onOpenChange = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(true);
      const [query, setQuery] = useState("");
      return (
        <WorkspaceSearch
          open={open}
          onOpenChange={(next) => {
            onOpenChange(next);
            setOpen(next);
          }}
          query={query}
          setQuery={setQuery}
          artifacts={sampleArtifacts}
          onOpenArtifact={onOpenArtifact}
          onOpenSettings={onOpenSettings}
          finalFocus={false}
          actions={[
            {
              id: "settings",
              title: "Settings",
              keywords: "preferences",
              icon: StubIcon,
              onSelect: () => onOpenSettings(),
            },
            {
              id: "fullscreen",
              title: "Fullscreen",
              keywords: "focus expand",
              icon: StubIcon,
              pressed: true,
              onSelect: onFullscreen,
            },
          ]}
          currentTab={{
            title: "Architecture review",
            actions: [
              {
                id: "download",
                title: "Download",
                keywords: "export save",
                icon: StubIcon,
                onSelect: vi.fn(),
              },
            ],
          }}
        />
      );
    }

    render(<Harness />);
    await act(settle);

    expect(screen.getByRole("dialog", { name: "Search and controls" })).toBeTruthy();
    const input = screen.getByLabelText("Search artifacts");
    expect(document.activeElement).toBe(input);

    expect(screen.getByRole("option", { name: "Fullscreen" }).getAttribute("aria-checked")).toBe(
      "true",
    );

    // Empty query does not auto-highlight, so Enter does nothing until navigating.
    await user.keyboard("{Enter}");
    expect(onOpenSettings).not.toHaveBeenCalled();
    expect(onFullscreen).not.toHaveBeenCalled();

    // Two ArrowDown presses enter keyboard highlight mode (Settings -> Fullscreen), then Enter runs Fullscreen.
    const commandRoot = input.closest(".search-command") as HTMLElement;
    expect(commandRoot.getAttribute("data-highlight-mode")).toBe("pointer");
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(commandRoot.getAttribute("data-highlight-mode")).toBe("keyboard");
    expect(onFullscreen).toHaveBeenCalledTimes(1);

    // Pointer movement returns highlight mode to pointer so hover never sticks in focus style.
    fireEvent.pointerMove(commandRoot);
    expect(commandRoot.getAttribute("data-highlight-mode")).toBe("pointer");

    // Typing filters to matching artifacts and settings without rendering CommandEmpty.
    await user.type(input, "Interactive");
    expect(screen.getByRole("option", { name: /Interactive preview/ })).toBeTruthy();
    expect(commandRoot.querySelector(".search-empty")).toBeNull();
    await user.keyboard("{Enter}");
    expect(onOpenArtifact).toHaveBeenCalledWith("art-2");

    // Non-matching query renders CommandEmpty status message.
    await user.clear(input);
    await user.type(input, "no-such-match-xyz");
    expect(screen.getByText("No matches. Try another title, action, or setting.")).toBeTruthy();

    // Agent bridge discovers Search artifacts command input and runs a matching action.
    await user.clear(input);
    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }
    const run = await agent.act({
      steps: [
        { ref: "Search artifacts", action: "setQuery", args: ["voice"] },
        { ref: "Search artifacts", action: "run", args: ["setting:voice"] },
      ],
    });
    expect(run.ok, run.error?.message).toBe(true);
    expect(onOpenSettings).toHaveBeenCalledWith("voice");

    // Single Escape closes the dialog even when query is non-empty.
    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });
});

describe("TabOverflow and TabBar", () => {
  function TabBarHarness({
    onReorder = vi.fn(),
    onTrash = vi.fn().mockResolvedValue(undefined),
    onRestore = vi.fn().mockResolvedValue(undefined),
  }: {
    onReorder?: (id: string, targetId: string, edge: "before" | "after") => void;
    onTrash?: (id: string) => Promise<void>;
    onRestore?: (id: string) => Promise<void>;
  }) {
    const [overflowOpen, setOverflowOpen] = useState(false);
    const [selectedId, setSelectedId] = useState<string | null>("tab-1");
    const tabButtons = useRef(new Map<string, HTMLButtonElement>());
    const controlsButton = useRef<HTMLButtonElement>(null);

    const tabs: Tab[] = [
      {
        id: "tab-1",
        groupId: "g1",
        type: "file",
        title: "Alpha",
        state: { version: 1, data: { artifactId: "art-1" } },
      },
      {
        id: "tab-2",
        groupId: "g1",
        type: "file",
        title: "Beta",
        state: { version: 1, data: { artifactId: "art-2" } },
      },
    ];
    const retainedTabs: RetainedTab[] = [
      { tab: tabs[0]!, permanent: true, lastVisibleAt: Date.now(), trashedAt: null },
      { tab: tabs[1]!, permanent: false, lastVisibleAt: Date.now(), trashedAt: null },
      {
        tab: {
          id: "tab-3",
          groupId: "g1",
          type: "file",
          title: "Old draft",
          state: { version: 1, data: {} },
        },
        permanent: false,
        lastVisibleAt: Date.now() - 10_000,
        trashedAt: Date.now() - 1000,
      },
    ];
    const artifacts = new Map(sampleArtifacts.map((entry) => [entry.id, entry]));

    return (
      <TabBar
        tabs={tabs}
        retainedTabs={retainedTabs}
        onPermanent={vi.fn().mockResolvedValue(undefined)}
        onRestore={onRestore}
        onVisible={vi.fn()}
        selectedId={selectedId}
        artifacts={artifacts}
        unread={new Set()}
        unreadTabs={new Set()}
        labels={{ remoteName: () => undefined, platform: "win32" }}
        tabButtons={tabButtons}
        controlsButton={controlsButton}
        searchOpen={false}
        overflowOpen={overflowOpen}
        onOverflowChange={setOverflowOpen}
        restoreOverflowFocus
        onSelect={(id) => setSelectedId(id)}
        onReorder={onReorder}
        onClose={vi.fn().mockResolvedValue(undefined)}
        onTrash={onTrash}
        onSearch={vi.fn()}
      />
    );
  }

  test("Popover opens and closes, SegmentedControl switches retention filters, and Trashcan view works", async () => {
    const user = userEvent.setup();
    render(<TabBarHarness />);

    const trigger = screen.getByRole("button", { name: "Tabs and Trashcan, 2 active tabs" });
    await user.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Active tabs" });
    expect(dialog).toBeTruthy();

    // SegmentedControl filters Permanent / Temporary / All.
    const permanent = screen.getByRole("radio", { name: "Permanent" });
    const temporary = screen.getByRole("radio", { name: "Temporary" });
    const all = screen.getByRole("radio", { name: "All" });
    expect(all.getAttribute("aria-checked")).toBe("true");

    await user.click(permanent);
    expect(permanent.getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByRole("button", { name: /^Architecture review/ })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /^Interactive preview/ })).toBeNull();

    await user.click(temporary);
    expect(temporary.getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByRole("button", { name: /^Interactive preview/ })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /^Architecture review/ })).toBeNull();

    await user.click(all);

    // Switch to Trashcan view and verify trashed entry + Empty Trashcan trigger.
    await user.click(screen.getByRole("button", { name: "Trashcan" }));
    expect(screen.getByRole("heading", { name: "Trashcan" })).toBeTruthy();
    expect(screen.getByText("Old draft")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Empty Trashcan…/ })).toBeTruthy();

    // Agent bridge sees every named control in the open drawer.
    const components = agent
      .snapshot()
      .filter((entry) => !entry.offPage && entry.component !== "more");
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();

    // Clicking the trigger while open closes the drawer.
    await user.click(trigger);
    expect(screen.getByRole("dialog", { name: "Active tabs" })).toBeTruthy();
    await user.click(trigger);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("dropping a dragged strip tab onto Trashcan inside the open drawer commits without dismissing first", async () => {
    const onTrash = vi.fn().mockResolvedValue(undefined);
    let currentHit: Element | null = null;
    const hitSpy = vi.spyOn(document, "elementFromPoint").mockImplementation(() => currentHit);
    render(<TabBarHarness onTrash={onTrash} />);

    try {
      const trigger = screen.getByRole("button", { name: "Tabs and Trashcan, 2 active tabs" });
      const stripTab = document.querySelector<HTMLElement>('[data-slot="tab-dock-tab"]')!;

      // Hover over the drawer trigger while dragging, wait for 350ms dwell to open Popover.
      currentHit = trigger;
      stripTab.dispatchEvent(pointerEvent("pointerdown", 120, 10));
      document.dispatchEvent(pointerEvent("pointermove", 20, 10));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
      });

      const dialog = screen.getByRole("dialog", { name: "Active tabs" });
      expect(dialog).toBeTruthy();
      // initialFocus="none" while dragging: input must not steal focus.
      expect(document.activeElement).not.toBe(screen.getByLabelText("Search tabs"));

      // Move over Trashcan inside the drawer and release pointer.
      const trashButton = screen.getByRole("button", { name: "Trashcan" });
      currentHit = trashButton;
      document.dispatchEvent(pointerEvent("pointermove", 40, 300));
      await act(settle);
      expect(trashButton.closest("[data-drop-target]")).toBeTruthy();

      document.dispatchEvent(pointerEvent("pointerup", 40, 300));
      await act(settle);

      expect(onTrash).toHaveBeenCalledWith("tab-1");
      expect(screen.getByRole("dialog", { name: "Active tabs" })).toBeTruthy();
    } finally {
      hitSpy.mockRestore();
    }
  });

  test("always-permanent pull-requests and github-workspace tabs appear in drawer with lock and support Delete to trash, while singletons stay excluded", async () => {
    const user = userEvent.setup();
    const onTrash = vi.fn().mockResolvedValue(undefined);
    function PermanentTabsHarness() {
      const [overflowOpen, setOverflowOpen] = useState(true);
      const tabButtons = useRef(new Map<string, HTMLButtonElement>());
      const controlsButton = useRef<HTMLButtonElement>(null);
      const tabs: Tab[] = [
        {
          id: "tab-memory",
          groupId: "g1",
          type: "memory",
          title: "Librarian",
          state: { version: 2, data: {} },
        },
        {
          id: "tab-pr",
          groupId: "g1",
          type: "pull-requests",
          title: "Scope PRs",
          state: { version: 1, data: { artifactId: "art-pr" } },
        },
        {
          id: "tab-ws",
          groupId: "g1",
          type: "github-workspace",
          title: "Scope Board",
          state: { version: 1, data: { artifactId: "art-ws" } },
        },
      ];
      const retainedTabs: RetainedTab[] = tabs.map((tab) => ({
        tab,
        permanent: true,
        lastVisibleAt: Date.now(),
        trashedAt: null,
      }));
      return (
        <TabBar
          tabs={tabs}
          retainedTabs={retainedTabs}
          onPermanent={vi.fn().mockResolvedValue(undefined)}
          onRestore={vi.fn().mockResolvedValue(undefined)}
          onVisible={vi.fn()}
          selectedId="tab-pr"
          artifacts={new Map()}
          unread={new Set()}
          unreadTabs={new Set()}
          labels={{ remoteName: () => undefined, platform: "win32" }}
          tabButtons={tabButtons}
          controlsButton={controlsButton}
          searchOpen={false}
          overflowOpen={overflowOpen}
          onOverflowChange={setOverflowOpen}
          restoreOverflowFocus
          onSelect={vi.fn()}
          onReorder={vi.fn()}
          onClose={vi.fn().mockResolvedValue(undefined)}
          onTrash={onTrash}
          onSearch={vi.fn()}
        />
      );
    }

    render(<PermanentTabsHarness />);
    // Drawer excludes singleton Librarian, so count is 2 (PR inbox + GitHub workspace).
    expect(screen.getByRole("button", { name: "Tabs and Trashcan, 2 active tabs" })).toBeTruthy();
    const dialog = screen.getByRole("dialog", { name: "Active tabs" });
    expect(within(dialog).queryByRole("button", { name: /^Librarian/ })).toBeNull();
    const prRowButton = within(dialog).getByRole("button", { name: /^Scope PRs/ });
    const wsRowButton = within(dialog).getByRole("button", { name: /^Scope Board/ });
    expect(prRowButton.getAttribute("aria-description")).toContain("Delete moves to Trashcan");
    expect(wsRowButton.getAttribute("aria-description")).toContain("Delete moves to Trashcan");
    // Always-permanent tabs show a lock indicator and no permanence toggle button.
    expect(within(dialog).getByRole("img", { name: "Always permanent: Scope PRs" })).toBeTruthy();
    expect(within(dialog).getByRole("img", { name: "Always permanent: Scope Board" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /Make temporary/ })).toBeNull();

    // Pressing Delete on a drawer row invokes onTrash for that tab.
    prRowButton.focus();
    await user.keyboard("{Delete}");
    expect(onTrash).toHaveBeenCalledWith("tab-pr");
  });
});
