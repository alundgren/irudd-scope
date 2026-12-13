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
import { prototypeThumbnail } from "../../apps/desktop/src/prototype/run.ts";
import { saveCanvasToolbarState } from "../../apps/desktop/src/plugins/canvas/toolbar-state.ts";
import { SettingsContext } from "../../apps/desktop/src/renderer/settings-context.tsx";
import type { Tab, TabState } from "../../apps/desktop/src/workspace/contract.ts";
import type { AppCommand } from "../../apps/desktop/src/capabilities/contract.ts";
import type { TabCommand, TabContext } from "../../apps/desktop/src/plugins/api.ts";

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
      app: {
        command: vi.fn(async (cmd: AppCommand) => {
          switch (cmd.action) {
            case "capabilities-read":
              return {
                tabId: cmd.tabId,
                grants: {
                  "external-links": { enabled: true, config: {}, updatedAt: null },
                  windows: { enabled: true, config: {}, updatedAt: null },
                  vfs: { enabled: false, config: {}, updatedAt: null },
                  "github-workspace": { enabled: false, config: {}, updatedAt: null },
                },
              };
            case "capabilities-set":
              return {
                ok: true,
                snapshot: {
                  tabId: cmd.tabId,
                  grants: {
                    "external-links": {
                      enabled: cmd.capability === "external-links" ? cmd.enabled : true,
                      config: {},
                      updatedAt: Date.now(),
                    },
                    windows: {
                      enabled: cmd.capability === "windows" ? cmd.enabled : true,
                      config: {},
                      updatedAt: Date.now(),
                    },
                    vfs: {
                      enabled: cmd.capability === "vfs" ? cmd.enabled : false,
                      config: {},
                      updatedAt: Date.now(),
                    },
                    "github-workspace": {
                      enabled: cmd.capability === "github-workspace" ? cmd.enabled : false,
                      config: {},
                      updatedAt: Date.now(),
                    },
                  },
                },
                autoEnabled: [],
                disabled: cmd.enabled ? [] : [cmd.capability],
              };
            case "capability-log":
            case "drive-trace-read":
              return [];
            case "capability-confirm":
              return { ok: true, result: null };
            case "migration-status":
              return {
                tabId: cmd.tabId,
                apiStatus: "supported",
                codeApi: 1,
                minSupportedApi: 1,
                currentApi: 1,
                codeDataVersion: 1,
                hostDataVersion: 1,
                state: "ready",
                pendingSteps: [],
                missingSteps: [],
                checkpoints: [],
                matchingCheckpointId: null,
                canRevertToMatchedCode: true,
                staging: null,
              };
            default:
              return undefined;
          }
        }),
        onEvent: vi.fn(() => () => {}),
        invokeCapability: vi.fn().mockResolvedValue({ ok: true, result: null }),
      },
    },
  });
  return { canvasStep, chatLayout };
}

function makeTabContext(
  tabId: string,
  setState: (state: TabState) => void,
  onRename: (title: string) => void,
  onTabCommands: (commands: readonly TabCommand[]) => void = () => {},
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
    setTabCommands: onTabCommands,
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
    const { canvasStep, chatLayout } = stubScope(
      makeAppSnapshot(cardId, makeTwoScreenContent(), true),
    );
    const onRename = vi.fn();

    function Harness({
      initialMode,
      active = true,
      hidden = false,
      viewing = false,
    }: {
      initialMode: "edit" | "use";
      active?: boolean;
      hidden?: boolean;
      viewing?: boolean;
    }) {
      const [state, setState] = useState<AppTabState>(() => appTabState(cardId, initialMode));
      const [title, setTitle] = useState("Demo App");
      const tab: Tab = {
        id: tabId,
        groupId: "00000000-0000-4000-8000-000000000001",
        type: "app",
        title,
        state,
        ...(hidden ? { hidden: true } : {}),
      };
      return (
        <SettingsContext.Provider
          value={{ settings: { cardChatEnabled: true } as never, openSettings: () => {} }}
        >
          <AppView
            tab={tab}
            active={active}
            viewing={viewing}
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

    const { container, rerender } = render(<Harness initialMode="edit" />);
    const toolbar = await screen.findByRole("toolbar", { name: "App" });
    expect(within(toolbar).getByLabelText("App name")).toBeTruthy();
    expect(within(toolbar).getByRole("combobox", { name: "Screen" })).toBeTruthy();
    expect(within(toolbar).getByRole("combobox", { name: "Viewport" })).toBeTruthy();
    expect(container.querySelector(".canvas-chat-slot")).toBeTruthy();

    // Escape in the app name field prevents default (so fullscreen does not also exit) and reverts.
    const nameInput = within(toolbar).getByLabelText<HTMLInputElement>("App name");
    await user.click(nameInput);
    await user.type(nameInput, " unsaved");
    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    nameInput.dispatchEvent(escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(nameInput.value).toBe("Demo App");

    // Rename syncs through TabContext.rename.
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
    // Standalone app frames also omit the Canvas camera meta tag.
    const frame = container.querySelector<HTMLIFrameElement>("iframe.prototype-frame")!;
    expect(frame.srcdoc).not.toContain('name="scope-camera"');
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

    // Switching to another tab or fullscreen View keeps chat open (bounds: null without closed: true).
    chatLayout.mockClear();
    rerender(<Harness initialMode="edit" active={false} />);
    await act(settle);
    expect(chatLayout).not.toHaveBeenCalledWith(expect.objectContaining({ closed: true }));
    rerender(<Harness initialMode="edit" active viewing />);
    await act(settle);
    expect(screen.queryByRole("toolbar", { name: "App" })).toBeNull();
    expect(container.querySelector(".canvas-chat-slot")).toBeNull();
    expect(chatLayout).not.toHaveBeenCalledWith(expect.objectContaining({ closed: true }));
    rerender(<Harness initialMode="edit" active viewing={false} />);
    await act(settle);

    // Switching to Use mode hides toolbar and chat slot, and closes the chat session.
    chatLayout.mockClear();
    await user.click(
      within(screen.getByRole("toolbar", { name: "App" })).getByRole("radio", { name: "Use" }),
    );
    await act(settle);
    expect(screen.queryByRole("toolbar", { name: "App" })).toBeNull();
    expect(container.querySelector(".canvas-chat-slot")).toBeNull();
    expect(chatLayout).toHaveBeenCalledWith({
      target: { tabId, cardId },
      bounds: null,
      closed: true,
    });
    const editTrigger = screen.getByRole("button", { name: "Edit app" });
    await user.click(editTrigger);
    await act(settle);
    expect(screen.getByRole("toolbar", { name: "App" })).toBeTruthy();

    // Hiding the app tab to the drawer also closes its chat session.
    chatLayout.mockClear();
    rerender(<Harness initialMode="edit" active={false} hidden />);
    await act(settle);
    expect(chatLayout).toHaveBeenCalledWith({
      target: { tabId, cardId },
      bounds: null,
      closed: true,
    });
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
      await import("../../apps/desktop/src/prototype/ui-sdk/runtime.ts");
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

      // Without scope-camera meta (app and offscreen frames), Space, Ctrl+wheel, and Ctrl+± are not swallowed.
      posted.length = 0;
      const spaceKey = new KeyboardEvent("keydown", {
        key: " ",
        code: "Space",
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(spaceKey);
      expect(spaceKey.defaultPrevented).toBe(false);

      const ctrlWheel = new WheelEvent("wheel", {
        deltaY: -120,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ctrlWheel);
      expect(ctrlWheel.defaultPrevented).toBe(false);

      const ctrlPlus = new KeyboardEvent("keydown", {
        key: "+",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(ctrlPlus);
      expect(ctrlPlus.defaultPrevented).toBe(false);
      expect(posted).toEqual([]);
    } finally {
      meta.remove();
      if (originalParent) Object.defineProperty(window, "parent", originalParent);
    }
  });

  test("ignores commands when no scope-channel meta is present and stamps offscreen FrameRun with channel", async () => {
    const run = prototypeThumbnail(makeTwoScreenContent());
    expect(run).not.toBeNull();
    expect(run!.channel).toBeTruthy();
    expect(run!.html).toContain(`<meta name="scope-channel" content="${run!.channel}" />`);
    expect(run!.html).not.toContain('name="scope-camera"');

    vi.resetModules();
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
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "prototype:errors", id: "req-no-meta" },
          source: fakeParent as unknown as MessageEventSource,
        }),
      );
      await settle();
      expect(posted).toEqual([]);
    } finally {
      if (originalParent) Object.defineProperty(window, "parent", originalParent);
    }
  });
});
