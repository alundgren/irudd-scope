import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import type { SessionsReply } from "../../packages/sessions/src/contract.ts";
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { WorkspaceContentWindow } from "../../apps/desktop/src/plugins/github-workspace/content-window.tsx";
import type { WorkspaceFrameHost } from "../../apps/desktop/src/plugins/github-workspace/frame-host.ts";
import { ContentWindowView } from "../../apps/desktop/src/plugins/pull-requests/content-window.tsx";
import type { PullRequestsFrameHost } from "../../apps/desktop/src/plugins/pull-requests/frame-host.ts";
import { Choice, PageTabs } from "../../apps/desktop/src/plugins/sessions/parts.tsx";
import { SessionsView } from "../../apps/desktop/src/plugins/sessions/view.tsx";
import { ContentWindow } from "../../apps/desktop/src/renderer/components/ui/content-window.tsx";

const agent = createAgent({
  allow: (step) => !step.confirm,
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
