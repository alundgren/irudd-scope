import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type {
  CanvasSnapshot,
  CardContent,
} from "../../apps/desktop/src/canvas-records/contract.ts";
import { AppView } from "../../apps/desktop/src/plugins/app/view.tsx";
import { appTabState, type AppTabState } from "../../apps/desktop/src/plugins/app/contract.ts";
import { BoardToolbar } from "../../apps/desktop/src/plugins/canvas/board-toolbar.tsx";
import { CardEditor } from "../../apps/desktop/src/plugins/canvas/card-editor.tsx";
import { saveCanvasToolbarState } from "../../apps/desktop/src/plugins/canvas/toolbar-state.ts";
import { SettingsContext } from "../../apps/desktop/src/renderer/settings-context.tsx";
import type { Tab, TabState } from "../../apps/desktop/src/workspace/contract.ts";
import type { TabContext } from "../../apps/desktop/src/plugins/api.ts";

function frameChannel(frame: HTMLIFrameElement): string {
  const match = /<meta name="scope-channel" content="([^"]+)"/.exec(frame.srcdoc);
  if (!match?.[1]) throw new Error("Expected scope-channel meta tag in srcdoc.");
  return match[1];
}

function makeTwoScreenContent(): CardContent {
  return {
    m1: { type: "meta", defaultScreen: "home", viewport: "fit" },
    s1: { type: "screen", name: "home", title: "Home", order: "a", html: "<h1>Home</h1>" },
    s2: {
      type: "screen",
      name: "settings",
      title: "Settings",
      order: "b",
      html: "<h1>Settings</h1>",
    },
  };
}

function makeAppSnapshot(cardId: string, content: CardContent, canUndo = false): CanvasSnapshot {
  return {
    board: {
      version: 0,
      cards: {
        [cardId]: { type: "prototype", title: "Demo App", x: 0, y: 0, w: 480, h: 320, z: "a" },
      },
    },
    cards: {
      [cardId]: { type: "prototype", typeVersion: 1, version: 1, content },
    },
    history: {
      [cardId]: { canUndo, canRedo: false, ...(canUndo ? { undoLabel: "Undo turn" } : {}) },
    },
  };
}

function stubScope(snapshot: CanvasSnapshot) {
  const canvasStep = vi.fn().mockResolvedValue({
    ok: true,
    version: 2,
    refs: {},
    replayedOver: [],
    kept: [],
    label: "Undo turn",
  });
  const chatLayout = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, {
    scope: {
      platform: "linux",
      canvasRead: vi.fn().mockResolvedValue(snapshot),
      canvasChange: vi.fn(),
      canvasStep,
      canvasIds: vi.fn().mockResolvedValue(["id000001"]),
      canvasToolbar: vi.fn().mockResolvedValue({ stowed: false }),
      saveCanvasToolbar: vi.fn().mockResolvedValue(undefined),
      canvasChatPanel: vi.fn().mockResolvedValue({ width: 360, hidden: false }),
      saveCanvasChatPanel: vi.fn().mockResolvedValue(undefined),
      onCanvasChatPanel: vi.fn(() => () => {}),
      onCanvasChanged: vi.fn(() => () => {}),
      chatLayout,
    },
  });
  return { canvasStep, chatLayout };
}

function makeTabContext(
  tabId: string,
  setState: (state: TabState) => void,
  onRename: (title: string) => void,
): TabContext {
  return {
    tabId,
    groupId: "00000000-0000-4000-8000-000000000001",
    events: { emit: () => {}, on: () => () => {} },
    updateState: setState,
    updateOverlayPosition: () => {},
    onBeforeClose: () => () => {},
    rename: onRename,
    close: () => {},
    onEscape: () => () => {},
  };
}

describe("AppView Edit/Use mode, Escape handling, and channel-nonce filtering", () => {
  const OriginalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  afterEach(() => {
    globalThis.ResizeObserver = OriginalResizeObserver;
    vi.restoreAllMocks();
  });

  test("supports Edit/Use mode switching, rename, Escape preservation, and channel-nonce filtering", async () => {
    const user = userEvent.setup();
    const cardId = "app00001";
    const tabId = "00000000-0000-4000-8000-000000000010";
    const { canvasStep } = stubScope(makeAppSnapshot(cardId, makeTwoScreenContent(), true));
    const onRename = vi.fn();

    function Harness({ initialMode }: { initialMode: "edit" | "use" }) {
      const [state, setState] = useState<AppTabState>(() => appTabState(cardId, initialMode));
      const [title, setTitle] = useState("Demo App");
      const tab: Tab = {
        id: tabId,
        groupId: "00000000-0000-4000-8000-000000000001",
        type: "app",
        title,
        state,
      };
      return (
        <SettingsContext.Provider
          value={{ settings: { cardChatEnabled: true } as never, openSettings: () => {} }}
        >
          <AppView
            tab={tab}
            active
            viewing={false}
            context={makeTabContext(
              tabId,
              (next) => setState(next as AppTabState),
              (next) => {
                setTitle(next);
                onRename(next);
              },
            )}
          />
        </SettingsContext.Provider>
      );
    }

    const { container } = render(<Harness initialMode="edit" />);
    const toolbar = await screen.findByRole("toolbar", { name: "App" });
    expect(within(toolbar).getByLabelText("App name")).toBeTruthy();
    expect(within(toolbar).getByRole("combobox", { name: "Screen" })).toBeTruthy();
    expect(within(toolbar).getByRole("combobox", { name: "Viewport" })).toBeTruthy();
    expect(container.querySelector(".canvas-chat-slot")).toBeTruthy();

    // Rename syncs through TabContext.rename.
    const nameInput = within(toolbar).getByLabelText("App name");
    await user.clear(nameInput);
    await user.type(nameInput, "Budget Tracker{Enter}");
    expect(onRename).toHaveBeenCalledWith("Budget Tracker");

    // Undo button delegates to canvasStep.
    await user.click(within(toolbar).getByRole("button", { name: "Undo Undo turn" }));
    expect(canvasStep).toHaveBeenCalledWith(
      expect.objectContaining({ tabId, target: { card: cardId }, direction: "undo" }),
    );

    // Escape never leaves Edit mode.
    fireEvent.keyDown(container.querySelector(".app-view")!, { key: "Escape" });
    await act(settle);
    expect(screen.getByRole("toolbar", { name: "App" })).toBeTruthy();

    // Channel-nonce validation: reject missing/wrong channel, accept matching channel.
    const frame = container.querySelector<HTMLIFrameElement>("iframe.prototype-frame")!;
    const channel1 = frameChannel(frame);
    const postSpy = vi.fn();
    Object.defineProperty(frame, "contentWindow", {
      configurable: true,
      value: { postMessage: postSpy },
    });

    const sendFromFrame = (data: Record<string, unknown>) =>
      window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow }));

    await act(async () => {
      sendFromFrame({ type: "prototype:error", message: "No channel" });
      sendFromFrame({ type: "prototype:error", message: "Wrong channel", channel: "bogus" });
      await settle();
    });
    expect(within(toolbar).queryByRole("button", { name: /error/ })).toBeNull();

    await act(async () => {
      sendFromFrame({ type: "prototype:ready", channel: channel1 });
      sendFromFrame({ type: "prototype:error", message: "Real error", channel: channel1 });
      await settle();
    });
    expect(within(toolbar).getByRole("button", { name: "1 error" })).toBeTruthy();

    // Selecting a screen sends prototype:screen stamped with the current channel nonce.
    await user.click(within(toolbar).getByRole("combobox", { name: "Screen" }));
    await user.click(screen.getByRole("option", { name: "Settings" }));
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "prototype:screen",
        input: "settings",
        channel: channel1,
      }),
      "*",
    );

    // Reload rotates the channel nonce and rejects messages carrying the previous channel.
    await user.click(within(toolbar).getByRole("button", { name: "Reload app" }));
    await act(settle);
    const reloaded = container.querySelector<HTMLIFrameElement>("iframe.prototype-frame")!;
    const channel2 = frameChannel(reloaded);
    expect(channel2).not.toBe(channel1);
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "prototype:error", message: "Stale mount", channel: channel1 },
          source: reloaded.contentWindow,
        }),
      );
      await settle();
    });
    expect(within(toolbar).queryByRole("button", { name: /error/ })).toBeNull();

    // Switching to Use mode hides toolbar and chat slot, showing quiet Edit control.
    await user.click(within(toolbar).getByRole("radio", { name: "Use" }));
    await act(settle);
    expect(screen.queryByRole("toolbar", { name: "App" })).toBeNull();
    expect(container.querySelector(".canvas-chat-slot")).toBeNull();
    const editTrigger = screen.getByRole("button", { name: "Edit app" });
    await user.click(editTrigger);
    await act(settle);
    expect(screen.getByRole("toolbar", { name: "App" })).toBeTruthy();
  });

  test("Promote to App appears only for prototype cards in BoardToolbar and CardEditor", () => {
    const onPromote = vi.fn();
    const { rerender } = render(
      <BoardToolbar
        name="Board"
        onRename={() => {}}
        history={undefined}
        selected={1}
        onAdd={() => {}}
        onStep={() => {}}
        onOpen={() => {}}
        onPromote={onPromote}
        onRestack={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Promote to App" })).toBeTruthy();

    rerender(
      <BoardToolbar
        name="Board"
        onRename={() => {}}
        history={undefined}
        selected={1}
        onAdd={() => {}}
        onStep={() => {}}
        onOpen={() => {}}
        onRestack={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "Promote to App" })).toBeNull();

    stubScope(makeAppSnapshot("card0001", {}));
    saveCanvasToolbarState({ stowed: false });
    render(
      <CardEditor
        tabId="00000000-0000-4000-8000-000000000099"
        cardId="card0001"
        card={{ type: "prototype", title: "Proto", x: 0, y: 0, w: 300, h: 200, z: "a" }}
        row={{ type: "prototype", typeVersion: 1, version: 0, content: {} }}
        highlighted={undefined}
        history={undefined}
        editable
        active
        camera={{ x: 0, y: 0, zoom: 1 }}
        onCamera={() => {}}
        onBack={() => {}}
        write={vi.fn()}
        step={() => {}}
        newId={() => "n1"}
        onFlush={() => () => {}}
        onPromote={onPromote}
      />,
    );
    expect(screen.getByRole("button", { name: "Promote to App" })).toBeTruthy();
  });
});

describe("prototype runtime channel nonce enforcement", () => {
  test("stamps outgoing messages with channel and ignores commands with wrong or missing channel", async () => {
    vi.resetModules();
    const meta = document.createElement("meta");
    meta.name = "scope-channel";
    meta.content = "nonce-test-123";
    document.head.append(meta);

    const posted: Record<string, unknown>[] = [];
    const fakeParent = {
      postMessage: vi.fn((msg: Record<string, unknown>) => {
        posted.push(msg);
      }),
    };
    const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", { configurable: true, value: fakeParent });

    try {
      await import("../../apps/desktop/src/plugins/canvas/cards/prototype/ui-sdk/runtime.ts");
      expect(posted).toContainEqual({ type: "prototype:ready", channel: "nonce-test-123" });
      posted.length = 0;

      // Missing channel is ignored.
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "prototype:errors", id: "req-missing" },
          source: fakeParent as unknown as MessageEventSource,
        }),
      );
      // Wrong channel is ignored.
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "prototype:errors", id: "req-wrong", channel: "wrong-nonce" },
          source: fakeParent as unknown as MessageEventSource,
        }),
      );
      await settle();
      expect(posted).toEqual([]);

      // Matching channel is answered and stamped with the nonce.
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "prototype:errors", id: "req-ok", channel: "nonce-test-123" },
          source: fakeParent as unknown as MessageEventSource,
        }),
      );
      await settle();
      expect(posted).toContainEqual({
        type: "prototype:result",
        id: "req-ok",
        ok: true,
        result: [],
        channel: "nonce-test-123",
      });
    } finally {
      meta.remove();
      if (originalParent) Object.defineProperty(window, "parent", originalParent);
    }
  });
});
