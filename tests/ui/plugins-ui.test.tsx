import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import type { LibrarianView } from "@irudd-scope/protocol/librarian";
import { emptyPromptDocument } from "@irudd-scope/protocol/prompts";
import type { SessionsReply } from "../../packages/sessions/src/contract.ts";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { TabContext } from "../../apps/desktop/src/plugins/api.ts";
import { WorkspaceContentWindow } from "../../apps/desktop/src/plugins/github-workspace/content-window.tsx";
import type { WorkspaceFrameHost } from "../../apps/desktop/src/plugins/github-workspace/frame-host.ts";
import { memoryPlugin } from "../../apps/desktop/src/plugins/memory/renderer.tsx";
import { PromptsView } from "../../apps/desktop/src/plugins/prompts/view.tsx";
import { ContentWindowView } from "../../apps/desktop/src/plugins/pull-requests/content-window.tsx";
import type { PullRequestsFrameHost } from "../../apps/desktop/src/plugins/pull-requests/frame-host.ts";
import { Choice, PageTabs } from "../../apps/desktop/src/plugins/sessions/parts.tsx";
import { SessionsView } from "../../apps/desktop/src/plugins/sessions/view.tsx";
import { ContentWindow } from "../../apps/desktop/src/renderer/components/ui/content-window.tsx";
import type { Tab, TabState } from "../../apps/desktop/src/workspace/contract.ts";

let approveConfirm = false;
const agent = createAgent({
  allow: (step) => !step.confirm || approveConfirm,
});

function visibleSnapshot() {
  return agent
    .snapshot()
    .filter(
      (entry) =>
        !entry.offPage &&
        entry.component !== "more" &&
        (entry as { component?: string }).component !== "closed",
    );
}

function assertAllControlsNamed() {
  const entries = visibleSnapshot();
  for (const entry of entries) {
    expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
  }
  return entries;
}

function pointerEvent(type: string, x: number, y: number, extra: PointerEventInit = {}) {
  const Init = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  return new Init(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: x,
    clientY: y,
    pointerId: 1,
    isPrimary: true,
    ...extra,
  });
}

function mockParentAndWindowRects(
  parent: HTMLElement,
  win: HTMLElement,
  initial = { left: 40, top: 30, width: 600, height: 420 },
  bounds = { left: 0, top: 0, width: 1000, height: 800 },
) {
  parent.getBoundingClientRect = () =>
    new DOMRect(bounds.left, bounds.top, bounds.width, bounds.height);
  win.getBoundingClientRect = () => {
    const left = parseFloat(win.style.left);
    const top = parseFloat(win.style.top);
    const width = parseFloat(win.style.width);
    const height = parseFloat(win.style.height);
    return new DOMRect(
      Number.isFinite(left) ? bounds.left + left : bounds.left + initial.left,
      Number.isFinite(top) ? bounds.top + top : bounds.top + initial.top,
      Number.isFinite(width) ? width : initial.width,
      Number.isFinite(height) ? height : initial.height,
    );
  };
}

function readBox(el: HTMLElement) {
  return {
    left: parseFloat(el.style.left),
    top: parseFloat(el.style.top),
    width: parseFloat(el.style.width),
    height: parseFloat(el.style.height),
  };
}

const originalScope = (window as { scope?: unknown }).scope;

function makeTabContext(
  tabId: string,
  updateState: (state: TabState) => void = () => {},
): TabContext {
  return {
    tabId,
    groupId: "00000000-0000-4000-8000-000000000001",
    events: { subscribe: () => () => {} } as unknown as TabContext["events"],
    updateState,
    updateOverlayPosition: () => {},
    onBeforeClose: () => () => {},
    rename: () => {},
    close: () => {},
    onEscape: () => () => {},
    setTabCommands: () => {},
  };
}

beforeEach(() => {
  approveConfirm = false;
});

afterEach(() => {
  (window as { scope?: unknown }).scope = originalScope;
  vi.restoreAllMocks();
});

describe("Shared ContentWindow and plugin wrappers", () => {
  test("moves and resizes via pointer and keyboard, activates shield during drag, maximizes on double-click, and cancels drag on Escape", async () => {
    const onActivate = vi.fn();
    const onClose = vi.fn();
    const attach = vi.fn();

    render(
      <div data-testid="host" style={{ position: "relative", width: 1000, height: 800 }}>
        <ContentWindow
          title="PR #42 Diff"
          srcDoc="<p>Hello</p>"
          frameName="test-frame"
          zIndex={5}
          attach={attach}
          onActivate={onActivate}
          onClose={onClose}
        />
      </div>,
    );

    const host = screen.getByTestId("host");
    const root = host.querySelector('[data-slot="floating-window"]') as HTMLElement;
    const titlebar = root.querySelector('[data-slot="floating-window-titlebar"]') as HTMLElement;
    const shield = root.querySelector('[data-slot="floating-window-shield"]') as HTMLElement;
    expect(root).toBeTruthy();
    expect(titlebar).toBeTruthy();
    expect(shield).toBeTruthy();
    expect(shield.hasAttribute("data-active")).toBe(false);
    mockParentAndWindowRects(host, root);

    // Close button gets initial focus
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Close content window" }),
    );

    // Pointer move activates shield and updates position
    act(() => {
      titlebar.dispatchEvent(pointerEvent("pointerdown", 100, 50));
      document.dispatchEvent(pointerEvent("pointermove", 150, 90));
    });
    await act(settle);
    expect(onActivate).toHaveBeenCalled();
    expect(root.hasAttribute("data-dragging")).toBe(true);
    expect(shield.hasAttribute("data-active")).toBe(true);
    expect(readBox(root)).toMatchObject({ left: 90, top: 70 });

    act(() => {
      document.dispatchEvent(pointerEvent("pointerup", 150, 90));
    });
    await act(settle);
    expect(root.hasAttribute("data-dragging")).toBe(false);
    expect(shield.hasAttribute("data-active")).toBe(false);
    expect(readBox(root)).toMatchObject({ left: 90, top: 70 });

    // Pointer resize activates shield and respects min size (360x240)
    const resizeHandle = screen.getByRole("button", { name: "Resize content window" });
    act(() => {
      resizeHandle.dispatchEvent(pointerEvent("pointerdown", 690, 490));
      document.dispatchEvent(pointerEvent("pointermove", 640, 450));
    });
    await act(settle);
    expect(root.getAttribute("data-resizing")).toBe("se");
    expect(shield.hasAttribute("data-active")).toBe(true);
    expect(readBox(root)).toMatchObject({ width: 550, height: 380 });

    // Escape mid-drag cancels resize without closing window
    act(() => {
      root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await act(settle);
    expect(root.hasAttribute("data-resizing")).toBe(false);
    expect(shield.hasAttribute("data-active")).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(readBox(root)).toMatchObject({ width: 600, height: 420 });

    // Frame drag and keyboard move (ArrowRight + Shift+ArrowDown) and Home reset on frame itself
    act(() => {
      root.dispatchEvent(pointerEvent("pointerdown", 100, 120));
      document.dispatchEvent(pointerEvent("pointermove", 120, 130));
      document.dispatchEvent(pointerEvent("pointerup", 120, 130));
    });
    await act(settle);
    expect(readBox(root)).toMatchObject({ left: 110, top: 80 });

    root.focus();
    fireEvent.keyDown(root, { key: "ArrowRight" });
    expect(readBox(root)).toMatchObject({ left: 120, top: 80 });
    fireEvent.keyDown(root, { key: "ArrowDown", shiftKey: true });
    expect(readBox(root)).toMatchObject({ left: 120, top: 120 });

    // Keyboard resize (ArrowRight + Shift+ArrowDown)
    resizeHandle.focus();
    fireEvent.keyDown(resizeHandle, { key: "ArrowRight" });
    fireEvent.keyDown(resizeHandle, { key: "ArrowDown", shiftKey: true });
    expect(readBox(root)).toMatchObject({ width: 610, height: 460 });

    // Home resets position/size back to CSS default
    root.focus();
    fireEvent.keyDown(root, { key: "Home" });
    expect(root.style.left).toBe("");

    // Double-click titlebar maximizes and hides resize grip
    fireEvent.doubleClick(titlebar);
    expect(root.hasAttribute("data-maximized")).toBe(true);
    expect(root.className).toContain("scope-content-maximized");
    expect(screen.queryByRole("button", { name: "Resize content window" })).toBeNull();
    expect(screen.getByRole("button", { name: "Restore content window" })).toBeTruthy();

    // Double-click again restores
    fireEvent.doubleClick(titlebar);
    expect(root.hasAttribute("data-maximized")).toBe(false);
    expect(screen.getByRole("button", { name: "Resize content window" })).toBeTruthy();

    // Escape while idle closes the window
    fireEvent.keyDown(root, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    // Agent discoverability and action check
    const entries = assertAllControlsNamed();
    const labels = entries.map((e) => e.label);
    expect(labels).toContain("PR #42 Diff");
    expect(labels).toContain("Close content window");
    const maxStep = await agent.act({
      steps: [{ ref: "PR #42 Diff", action: "setMaximized", args: [true] }],
    });
    expect(maxStep.ok, maxStep.error?.message).toBe(true);
    expect(root.hasAttribute("data-maximized")).toBe(true);
  });

  test("pull-requests and github-workspace wrappers delegate to ContentWindow with keyboard resize parity", async () => {
    const prClose = vi.fn(async () => {});
    const wsClose = vi.fn(async () => {});
    const prHost = {
      attach: vi.fn(),
      focus: vi.fn(),
      close: prClose,
    } as unknown as PullRequestsFrameHost;
    const wsHost = {
      attach: vi.fn(),
      focus: vi.fn(),
      close: wsClose,
    } as unknown as WorkspaceFrameHost;

    const { rerender } = render(
      <div data-testid="host" style={{ position: "relative", width: 1000, height: 800 }}>
        <ContentWindowView
          content={{
            title: "PR Preview",
            html: "<p>PR</p>",
            z: 2,
            identity: { tabId: "t1", channel: "c1" },
            environment: { id: "w1", openerId: "main", context: null },
          }}
          host={prHost}
          onError={() => {}}
        />
      </div>,
    );

    const host = screen.getByTestId("host");
    const prRoot = host.querySelector(".scope-content-window") as HTMLElement;
    expect(prRoot).toBeTruthy();
    mockParentAndWindowRects(host, prRoot);
    const prResize = screen.getByRole("button", { name: "Resize content window" });
    fireEvent.keyDown(prResize, { key: "ArrowRight", shiftKey: true });
    expect(readBox(prRoot).width).toBe(640);
    await userEvent.click(screen.getByRole("button", { name: "Close content window" }));
    expect(prClose).toHaveBeenCalledWith("w1");

    rerender(
      <div data-testid="host" style={{ position: "relative", width: 1000, height: 800 }}>
        <WorkspaceContentWindow
          content={{
            title: "Issue #7",
            html: "<p>Issue</p>",
            z: 3,
            identity: { tabId: "t2", channel: "c2" },
            environment: { id: "w2", openerId: "main", context: null },
          }}
          host={wsHost}
          onError={() => {}}
        />
      </div>,
    );

    const wsRoot = host.querySelector(".scope-github-workspace-window") as HTMLElement;
    expect(wsRoot).toBeTruthy();
    mockParentAndWindowRects(host, wsRoot);
    // github-workspace now supports keyboard resize!
    const wsResize = screen.getByRole("button", { name: "Resize window" });
    fireEvent.keyDown(wsResize, { key: "ArrowDown", shiftKey: true });
    expect(readBox(wsRoot).height).toBe(460);
    await userEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(wsClose).toHaveBeenCalledWith("w2");
  });
});

describe("PromptsView Resizable splitter and Menu", () => {
  function setupPromptScope() {
    const empty = emptyPromptDocument();
    const doc = {
      ...empty,
      parts: {
        ...empty.parts,
        subject: { itemId: null, text: "A brass workshop bench" },
      },
    };
    const exportPromptLibrary = vi.fn(async () => true);
    const copyPrompt = vi.fn(async () => {});
    const updateState = vi.fn();

    (window as { scope?: unknown }).scope = {
      platform: "win32",
      promptCommand: vi.fn(async (command: { action: string }) => {
        if (command.action === "read-workspace") {
          return {
            ok: true,
            value: { type: "workspace", workspace: { revision: 1, document: doc } },
          };
        }
        return {
          ok: true,
          value: { type: "workspace", workspace: { revision: 2, document: doc } },
        };
      }),
      loadPromptDraft: vi.fn(async () => null),
      savePromptDraft: vi.fn(async () => {}),
      onPromptsChanged: vi.fn(() => () => {}),
      onPromptsReconnected: vi.fn(() => () => {}),
      exportPromptLibrary,
      copyPrompt,
    };

    const tab: Tab = {
      id: "00000000-0000-4000-8000-000000000010",
      groupId: "00000000-0000-4000-8000-000000000001",
      type: "prompts",
      title: "Prompts",
      state: { version: 1, data: { divider: 0.65 } },
    };

    const context = makeTabContext(tab.id, updateState);

    return { tab, context, exportPromptLibrary, copyPrompt, updateState };
  }

  test("resizes via keyboard and pointer drag without localStorage, opens/closes Menu, and confirms Reset for agents", async () => {
    const user = userEvent.setup();
    const { tab, context, exportPromptLibrary, updateState } = setupPromptScope();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    render(<PromptsView tab={tab} active focus={false} viewing={false} context={context} />);

    // Wait for prompt document to load
    await waitFor(() => {
      expect((screen.getByRole("textbox", { name: "Subject" }) as HTMLTextAreaElement).value).toBe(
        "A brass workshop bench",
      );
    });

    // Resizable separator
    const separator = screen.getByRole("separator", {
      name: "Editor and combined prompt divider",
    });
    expect(separator.getAttribute("aria-orientation")).toBe("horizontal");
    const split = separator.closest('[data-slot="resizable"]') as HTMLElement;
    expect(split).toBeTruthy();
    split.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 600);
    separator.getBoundingClientRect = () => new DOMRect(0, 390, 1000, 16);

    const beforeNow = Number(separator.getAttribute("aria-valuenow"));
    expect(beforeNow).toBe(65);

    // Keyboard resize (ArrowUp shrinks top panel by step=2)
    separator.focus();
    fireEvent.keyDown(separator, { key: "ArrowUp" });
    fireEvent.keyUp(separator, { key: "ArrowUp" });
    expect(Number(separator.getAttribute("aria-valuenow"))).toBe(63);
    expect(updateState).toHaveBeenCalledWith({
      version: 1,
      data: { divider: 0.63 },
    });

    // Pointer drag moves divider down and commits
    const panels = split.querySelectorAll<HTMLElement>('[data-slot="resizable-panel"]');
    panels[0]!.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 390);
    panels[1]!.getBoundingClientRect = () => new DOMRect(0, 406, 1000, 194);
    const hitSpy = vi.spyOn(document, "elementFromPoint").mockReturnValue(separator);
    try {
      act(() => {
        separator.dispatchEvent(pointerEvent("pointerdown", 500, 398));
        document.dispatchEvent(pointerEvent("pointermove", 500, 458));
        document.dispatchEvent(pointerEvent("pointerup", 500, 458));
      });
      await act(settle);
    } finally {
      hitSpy.mockRestore();
    }
    expect(Number(separator.getAttribute("aria-valuenow"))).toBeGreaterThan(63);
    expect(setItemSpy).not.toHaveBeenCalled();

    // Home resets the divider back to 67% and persists 0.67
    separator.focus();
    fireEvent.keyDown(separator, { key: "Home" });
    expect(Number(separator.getAttribute("aria-valuenow"))).toBe(67);
    expect(updateState).toHaveBeenLastCalledWith({
      version: 1,
      data: { divider: 0.67 },
    });

    // Menu opens, Escape closes and returns focus to trigger
    const menuTrigger = screen.getByRole("button", { name: "Prompt actions" });
    menuTrigger.focus();
    await user.click(menuTrigger);
    await act(settle);
    expect(screen.getByRole("menuitem", { name: "Export library ZIP" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await act(settle);
    await waitFor(() => {
      expect(screen.queryByRole("menuitem", { name: "Export library ZIP" })).toBeNull();
    });
    expect(document.activeElement).toBe(menuTrigger);

    // Selecting Menu item runs export and closes menu
    await user.click(menuTrigger);
    await user.click(screen.getByRole("menuitem", { name: "Export library ZIP" }));
    await waitFor(() => {
      expect(exportPromptLibrary).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole("menuitem", { name: "Export library ZIP" })).toBeNull();

    // Agent discoverability and confirmation gate on Reset
    const entries = assertAllControlsNamed();
    const labels = entries.map((e) => e.label);
    expect(labels).toContain("Reset");
    expect(labels).toContain("Prompt actions");
    expect(labels).toContain("Copy prompt");
    expect(labels).toContain("Prompt editor layout");

    const refused = await agent.act({ steps: [{ ref: "Reset", action: "press" }] });
    expect(refused.ok).toBe(false);
    expect((screen.getByRole("textbox", { name: "Subject" }) as HTMLTextAreaElement).value).toBe(
      "A brass workshop bench",
    );

    approveConfirm = true;
    const approved = await agent.act({ steps: [{ ref: "Reset", action: "press" }] });
    expect(approved.ok, approved.error?.message).toBe(true);
    expect((screen.getByRole("textbox", { name: "Subject" }) as HTMLTextAreaElement).value).toBe(
      "",
    );
  });
});

describe("MemoryView Tabs", () => {
  test("switches tabs via click and ArrowRight/ArrowLeft, updates panel visibility, and exposes controls to agents", async () => {
    const user = userEvent.setup();
    let currentState: LibrarianView = {
      version: 1,
      uiRevision: 1,
      view: "browse",
      query: "",
      directory: "",
      offset: 0,
      history: [],
      reminder: { enabled: false, dueAt: "2026-01-01T00:00:00.000Z" },
      bundle: { id: "personal", root: "/memory", formatVersion: 2 },
      facets: { stages: [], kinds: [], applicability: [], tags: [], tagTotal: 0 },
      displayed: { entries: [], truncated: false },
    };

    const librarianHuman = vi.fn(async (cmd: { action: string; view?: string }) => {
      if (cmd.action === "navigate" && cmd.view) {
        currentState = {
          ...currentState,
          uiRevision: currentState.uiRevision + 1,
          view: cmd.view as LibrarianView["view"],
          displayed:
            cmd.view === "browse"
              ? { entries: [], truncated: false }
              : cmd.view === "stages"
                ? {
                    counts: { bronze: 0, silver: 0, gold: 0, none: 0 },
                    columns: { bronze: [], silver: [], gold: [], none: [] },
                  }
                : cmd.view === "activity"
                  ? { page: [], total: 0, offset: 0, more: false }
                  : null,
        };
      }
      return currentState;
    });

    (window as { scope?: unknown }).scope = {
      platform: "win32",
      librarianRead: vi.fn(async () => currentState),
      onLibrarianChange: vi.fn(() => () => {}),
      librarianHuman,
      memory: vi.fn(async () => ({
        configuration: { repository: null, syncEnabled: false },
        machines: [],
      })),
      onMemoryChange: vi.fn(() => () => {}),
    };

    const tab: Tab = {
      id: "00000000-0000-4000-8000-000000000011",
      groupId: "00000000-0000-4000-8000-000000000001",
      type: "memory",
      title: "Memory",
      state: { version: 3, data: {} },
    };

    const MemoryView = memoryPlugin.View;
    render(
      <MemoryView
        tab={tab}
        active
        focus={false}
        viewing={false}
        context={makeTabContext(tab.id)}
      />,
    );

    const tablist = await screen.findByRole("tablist", { name: "Librarian views" });
    expect(tablist).toBeTruthy();

    const browseTab = screen.getByRole("tab", { name: "Browse" });
    const connectionsTab = screen.getByRole("tab", { name: "Connections" });
    const stagesTab = screen.getByRole("tab", { name: "Stages" });
    expect(browseTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("No memories found.")).toBeTruthy();

    // Keyboard ArrowRight moves to Connections
    browseTab.focus();
    await user.keyboard("{ArrowRight}");
    await waitFor(() => {
      expect(connectionsTab.getAttribute("aria-selected")).toBe("true");
    });
    expect(
      screen.getByText(
        "Choose a memory in Browse first. Connections shows the memories it links with.",
      ),
    ).toBeTruthy();

    // Click Stages switches panel
    await user.click(stagesTab);
    await waitFor(() => {
      expect(stagesTab.getAttribute("aria-selected")).toBe("true");
    });
    expect(
      screen.getByText(
        "Accepted memories by processing stage. A stage is not an approval; review is shown separately.",
      ),
    ).toBeTruthy();

    // Keyboard ArrowLeft goes back to Connections
    stagesTab.focus();
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => {
      expect(connectionsTab.getAttribute("aria-selected")).toBe("true");
    });

    // Agent discoverability and tab switch check
    const entries = assertAllControlsNamed();
    const labels = entries.map((e) => e.label);
    expect(labels).toContain("Librarian views");
    const tabStep = await agent.act({
      steps: [{ ref: "Librarian views", action: "select", args: ["Machines"] }],
    });
    expect(tabStep.ok, tabStep.error?.message).toBe(true);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Machines" }).getAttribute("aria-selected")).toBe(
        "true",
      );
    });
  });
});

describe("SessionsView Popover, PageTabs, and Choice", () => {
  function setupSessionsScope() {
    const now = new Date().toISOString();
    const reply: SessionsReply = {
      readAt: now,
      since: now,
      days: 3,
      threads: [
        {
          id: "t1",
          parentId: null,
          origin: "app_owned",
          project: "alpha",
          title: "Build the slice",
          models: ["claude-sonnet-4-5"],
          createdAt: now,
          cost: 0.12,
          tokens: {
            uncached: 100,
            cacheRead: 50,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            output: 40,
            reasoning: 0,
          },
          instructions: "Run full check",
          outcome: "Passed",
          messages: [],
        },
        {
          id: "t2",
          parentId: null,
          origin: "app_owned",
          project: "site",
          title: "Fix the site check",
          models: ["claude-sonnet-4-5"],
          createdAt: now,
          cost: 0.05,
          tokens: {
            uncached: 50,
            cacheRead: 10,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            output: 20,
            reasoning: 0,
          },
          instructions: "Lint check",
          outcome: "Fixed",
          messages: [],
        },
      ],
      calls: [
        {
          threadId: "t1",
          message: 1,
          model: "claude-sonnet-4-5",
          harness: "claude-code",
          kind: "shell",
          name: "shell",
          input: "cargo test",
          status: "failed",
          exit: 1,
          startedAt: now,
          durationMs: 500,
          outputChars: 20,
          outputHead: "test failed",
          outputTail: "",
        },
      ],
    };

    const readSessions = vi.fn(async () => reply);
    (window as { scope?: unknown }).scope = {
      platform: "win32",
      readSessions,
    };
    return { readSessions };
  }

  test("ScopePicker Popover opens, changes project inside .sessions-view, and closes on Escape; PageTabs and Choice switch via click and arrows", async () => {
    const user = userEvent.setup();
    setupSessionsScope();

    render(<SessionsView />);

    await screen.findByRole("button", { name: /^Build the slice/ });

    // PageTabs uses Tabs role="tab"
    const threadsTab = screen.getByRole("tab", { name: "Threads" });
    const callsTab = screen.getByRole("tab", { name: "Tool calls" });
    expect(threadsTab.getAttribute("aria-selected")).toBe("true");

    // Choice uses SegmentedControl role="radio"
    const titlesRadio = screen.getByRole("radio", { name: "Titles" });
    const toldRadio = screen.getByRole("radio", { name: "What they were told" });
    expect(titlesRadio.getAttribute("aria-checked")).toBe("true");

    // ArrowRight on Choice selects "What they were told"
    titlesRadio.focus();
    await user.keyboard("{ArrowRight}");
    expect(toldRadio.getAttribute("aria-checked")).toBe("true");
    await user.keyboard("{ArrowLeft}");
    expect(titlesRadio.getAttribute("aria-checked")).toBe("true");

    // ScopePicker Popover opens inside .sessions-view
    const scopeTrigger = screen.getByRole("button", { name: /All projects · last 3 days/ });
    await user.click(scopeTrigger);
    const projectCombo = screen.getByRole("combobox", { name: "Project" });
    expect(projectCombo.closest(".sessions-view")).toBeTruthy();

    // Selecting project keeps popover open and filters threads
    await user.click(projectCombo);
    await user.click(screen.getByRole("option", { name: "site" }));
    expect(screen.getByRole("button", { name: /site · last 3 days/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Build the slice/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Fix the site check/ })).toBeTruthy();

    // Escape closes popover
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("combobox", { name: "Project" })).toBeNull();
    });

    // Switch to Tool calls tab via ArrowRight
    threadsTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(callsTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("radiogroup", { name: "Group by" })).toBeTruthy();

    // Agent discoverability and control action check
    const entries = assertAllControlsNamed();
    const labels = entries.map((e) => e.label);
    expect(labels).toContain("Show");
    expect(labels).toContain("Group by");
    expect(labels).toContain("Reload");
    expect(labels.some((label) => /site · last 3 days/.test(label ?? ""))).toBe(true);
    const groupStep = await agent.act({
      steps: [{ ref: "Group by", action: "setValue", args: ["Program"] }],
    });
    expect(groupStep.ok, groupStep.error?.message).toBe(true);
    expect(screen.getByRole("radio", { name: "Program" }).getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  test("PageTabs and Choice controlled wrappers forward changes cleanly", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [page, setPage] = useState<"a" | "b">("a");
      const [choice, setChoice] = useState<"one" | "two">("one");
      return (
        <div>
          <PageTabs
            label="Sections"
            pages={[
              ["a", "Alpha"],
              ["b", "Beta"],
            ]}
            page={page}
            onPage={setPage}
          />
          <Choice
            label="Mode"
            options={[
              ["one", "One"],
              ["two", "Two"],
            ]}
            value={choice}
            onChange={setChoice}
          />
          <output data-testid="state">{`${page}:${choice}`}</output>
        </div>
      );
    }

    render(<Harness />);
    await user.click(screen.getByRole("tab", { name: "Beta" }));
    await user.click(screen.getByRole("radio", { name: "Two" }));
    expect(screen.getByTestId("state").textContent).toBe("b:two");
  });
});
