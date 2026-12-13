import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { AppCommand } from "../../apps/desktop/src/capabilities/contract.ts";
import type { AppMigrationStatus } from "../../apps/desktop/src/capabilities/migrations/contract.ts";
import type {
  CanvasChanged,
  CanvasSnapshot,
  CardContent,
} from "../../apps/desktop/src/canvas-records/contract.ts";
import { MAX_MESSAGE, type ChatState } from "../../apps/desktop/src/card-chat/contract.ts";
import { appTabState } from "../../apps/desktop/src/plugins/app/contract.ts";
import { AppView } from "../../apps/desktop/src/plugins/app/view.tsx";
import { ChatPanel } from "../../apps/desktop/src/plugins/canvas/chat/panel.tsx";
import { SettingsContext } from "../../apps/desktop/src/renderer/settings-context.tsx";
import type { Tab } from "../../apps/desktop/src/workspace/contract.ts";
import type { TabContext } from "../../apps/desktop/src/plugins/api.ts";

const TAB_ID = "00000000-0000-4000-8000-000000000088";
const GROUP_ID = "00000000-0000-4000-8000-000000000001";
const CARD_ID = "appmig01";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(content: CardContent, version = 1): CanvasSnapshot {
  return {
    board: {
      version: 0,
      cards: {
        [CARD_ID]: {
          type: "prototype",
          title: "Migration App",
          x: 0,
          y: 0,
          w: 480,
          h: 320,
          z: "a",
        },
      },
    },
    cards: {
      [CARD_ID]: { type: "prototype", typeVersion: 1, version, content },
    },
    history: {
      [CARD_ID]: { canUndo: true, canRedo: false, undoLabel: "Unrelated edit" },
    },
  };
}

function makeStatus(overrides: Partial<AppMigrationStatus> = {}): AppMigrationStatus {
  return {
    tabId: TAB_ID,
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
    ...overrides,
  };
}

function makeTabContext(): TabContext {
  return {
    tabId: TAB_ID,
    groupId: GROUP_ID,
    events: { emit: () => {}, on: () => () => {} },
    updateState: () => {},
    updateOverlayPosition: () => {},
    onBeforeClose: () => () => {},
    rename: () => {},
    close: () => {},
    onEscape: () => () => {},
    setTabCommands: () => {},
  };
}

function makeTab(): Tab {
  return {
    id: TAB_ID,
    groupId: GROUP_ID,
    type: "app",
    title: "Migration App",
    state: appTabState(CARD_ID, "edit"),
  };
}

describe("AppView migration safety gates, revert, checkpoint delete, and prefill clamping", () => {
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

  test("pauses iframe while migration status is loading, failed, or stale after a dataVersion bump", async () => {
    const user = userEvent.setup();
    const v1Content: CardContent = {
      m1: { type: "meta", api: 1, dataVersion: 1, capabilities: ["vfs"] },
      s1: { type: "screen", name: "home", order: "a", html: "<h1>v1</h1>" },
    };
    const v2Content: CardContent = {
      m1: { type: "meta", api: 1, dataVersion: 2, capabilities: ["vfs"] },
      s1: { type: "screen", name: "home", order: "a", html: "<h1>v2</h1>" },
      mig2: { type: "migration", targetVersion: 2, js: "export async function migrate() {}" },
    };

    let currentSnapshot = makeSnapshot(v1Content, 1);
    const canvasListeners = new Set<(event: CanvasChanged) => void>();
    const firstCheck = deferred<AppMigrationStatus>();
    const retryCheck = deferred<AppMigrationStatus>();
    const v2Check = deferred<AppMigrationStatus>();
    let statusCalls = 0;

    const appMigrationStatus = vi.fn(() => {
      statusCalls += 1;
      if (statusCalls === 1) return firstCheck.promise;
      if (statusCalls === 2) return retryCheck.promise;
      return v2Check.promise;
    });

    Object.assign(window, {
      scope: {
        platform: "linux",
        canvasRead: vi.fn(async () => currentSnapshot),
        canvasChange: vi.fn(),
        canvasStep: vi.fn(),
        canvasIds: vi.fn().mockResolvedValue(["id000001"]),
        canvasChatPanel: vi.fn().mockResolvedValue({ width: 360, hidden: true }),
        saveCanvasChatPanel: vi.fn().mockResolvedValue(undefined),
        onCanvasChatPanel: vi.fn(() => () => {}),
        onCanvasChanged: vi.fn((listener: (event: CanvasChanged) => void) => {
          canvasListeners.add(listener);
          return () => canvasListeners.delete(listener);
        }),
        chatLayout: vi.fn().mockResolvedValue(undefined),
        chatPrefill: vi.fn().mockResolvedValue(undefined),
        app: {
          command: vi.fn((cmd: AppCommand) => {
            switch (cmd.action) {
              case "capabilities-read":
                return Promise.resolve({
                  tabId: TAB_ID,
                  grants: {
                    "external-links": { enabled: true, config: {}, updatedAt: null },
                    windows: { enabled: true, config: {}, updatedAt: null },
                    vfs: { enabled: true, config: {}, updatedAt: null },
                    "github-workspace": { enabled: false, config: {}, updatedAt: null },
                  },
                });
              case "capability-log":
              case "drive-trace-read":
                return Promise.resolve([]);
              case "migration-status":
                return appMigrationStatus();
              default:
                return Promise.resolve(undefined);
            }
          }),
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn().mockResolvedValue({ ok: true, result: null }),
        },
      },
    });

    const { container } = render(
      <SettingsContext.Provider
        value={{ settings: { cardChatEnabled: true } as never, openSettings: () => {} }}
      >
        <AppView tab={makeTab()} active viewing={false} context={makeTabContext()} />
      </SettingsContext.Provider>,
    );
    await act(settle);

    // 1. While initial status check is still in flight, iframe MUST NOT mount.
    expect(container.querySelector("iframe.prototype-frame")).toBeNull();
    expect(screen.getByTestId("app-safe-state").textContent).toContain(
      "Checking app compatibility",
    );

    // 2. If status fetch fails, iframe stays unmounted and Retry check is offered with plain copy.
    await act(async () => {
      firstCheck.reject(new Error("Database busy"));
      await settle();
    });
    expect(container.querySelector("iframe.prototype-frame")).toBeNull();
    expect(screen.getByTestId("app-safe-state").textContent).toContain(
      "Could not check this app's compatibility right now",
    );

    // 3. Clicking Retry and receiving "ready" mounts the v1 iframe.
    await user.click(screen.getByRole("button", { name: "Retry check" }));
    await act(async () => {
      retryCheck.resolve(makeStatus({ state: "ready", codeDataVersion: 1, hostDataVersion: 1 }));
      await settle();
    });
    expect(container.querySelector("iframe.prototype-frame")).not.toBeNull();

    // 4. Agent bumps dataVersion 1 -> 2: iframe MUST unmount synchronously BEFORE v2Check resolves!
    currentSnapshot = makeSnapshot(v2Content, 2);
    await act(async () => {
      for (const listener of canvasListeners) {
        listener({ tabId: TAB_ID, target: { card: CARD_ID }, version: 2, actor: "agent" });
      }
      await settle();
    });
    expect(container.querySelector("iframe.prototype-frame")).toBeNull();
    expect(screen.getByTestId("app-safe-state")).toBeTruthy();

    // 5. Once v2Check resolves as migration-needed, iframe remains unmounted and banner appears.
    await act(async () => {
      v2Check.resolve(
        makeStatus({
          state: "migration-needed",
          codeDataVersion: 2,
          hostDataVersion: 1,
          pendingSteps: [2],
        }),
      );
      await settle();
    });
    expect(container.querySelector("iframe.prototype-frame")).toBeNull();
    expect(screen.getByTestId("app-migration-banner").getAttribute("data-migration-state")).toBe(
      "migration-needed",
    );
  });

  test("Stay on previous version calls appMigrationRevertCode (not undo/restore), hides when unavailable, and clamps long prefill errors", async () => {
    const user = userEvent.setup();
    const v2Content: CardContent = {
      m1: { type: "meta", api: 1, dataVersion: 2, capabilities: ["vfs"] },
      s1: { type: "screen", name: "home", order: "a", html: "<h1>v2</h1>" },
      mig2: { type: "migration", targetVersion: 2, js: "export async function migrate() {}" },
    };
    const hugeError = "E".repeat(25_000);
    const canvasStep = vi.fn();
    const appMigrationRevertCode = vi.fn().mockResolvedValue({
      ok: true,
      dataVersion: 1,
      cardVersion: 2,
      codeChanged: true,
    });
    const appMigrationRestoreCheckpoint = vi.fn();
    const appMigrationDeleteCheckpoint = vi.fn().mockResolvedValue({
      ok: true,
      deletedId: 9,
      status: makeStatus({
        state: "migration-needed",
        codeDataVersion: 2,
        hostDataVersion: 1,
        pendingSteps: [2],
        canRevertToMatchedCode: false,
        checkpoints: [],
      }),
    });
    const chatPrefill = vi.fn().mockResolvedValue(undefined);
    let currentStatus = makeStatus({
      state: "migration-needed",
      codeDataVersion: 2,
      hostDataVersion: 1,
      pendingSteps: [2],
      canRevertToMatchedCode: true,
      checkpoints: [
        {
          id: 9,
          tabId: TAB_ID,
          label: "Before migration v1 -> v2",
          codeVersion: 1,
          dataVersion: 2,
          fileCount: 1,
          totalBytes: 128,
          createdAt: Date.now(),
        },
      ],
      matchingCheckpointId: 9,
    });

    Object.assign(window, {
      scope: {
        platform: "linux",
        canvasRead: vi.fn().mockResolvedValue(makeSnapshot(v2Content, 1)),
        canvasChange: vi.fn(),
        canvasStep,
        canvasIds: vi.fn().mockResolvedValue(["id000001"]),
        canvasChatPanel: vi.fn().mockResolvedValue({ width: 360, hidden: false }),
        saveCanvasChatPanel: vi.fn().mockResolvedValue(undefined),
        onCanvasChatPanel: vi.fn(() => () => {}),
        onCanvasChanged: vi.fn(() => () => {}),
        chatLayout: vi.fn().mockResolvedValue(undefined),
        chatPrefill,
        app: {
          command: vi.fn(async (cmd: AppCommand) => {
            switch (cmd.action) {
              case "capabilities-read":
                return {
                  tabId: TAB_ID,
                  grants: {
                    "external-links": { enabled: true, config: {}, updatedAt: null },
                    windows: { enabled: true, config: {}, updatedAt: null },
                    vfs: { enabled: true, config: {}, updatedAt: null },
                    "github-workspace": { enabled: false, config: {}, updatedAt: null },
                  },
                };
              case "capability-log":
              case "drive-trace-read":
                return [];
              case "vfs-snapshot":
                return { ok: true, result: { seq: 0, entries: [] } };
              case "vfs-recent-deletes":
                return { ok: true, result: [] };
              case "migration-status":
                return currentStatus;
              case "migration-run":
                return {
                  ok: false,
                  fromVersion: 1,
                  toVersion: 2,
                  phase: "migrate",
                  failedStep: 2,
                  error: hugeError,
                  durationMs: 10,
                };
              case "migration-revert-code":
                return appMigrationRevertCode(cmd.tabId);
              case "migration-restore-checkpoint":
                return appMigrationRestoreCheckpoint({
                  tabId: cmd.tabId,
                  checkpointId: cmd.checkpointId,
                });
              case "migration-delete-checkpoint":
                return appMigrationDeleteCheckpoint({
                  tabId: cmd.tabId,
                  checkpointId: cmd.checkpointId,
                });
              default:
                return undefined;
            }
          }),
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn().mockResolvedValue({ ok: true, result: null }),
        },
      },
    });

    render(
      <SettingsContext.Provider
        value={{ settings: { cardChatEnabled: true } as never, openSettings: () => {} }}
      >
        <AppView tab={makeTab()} active viewing={false} context={makeTabContext()} />
      </SettingsContext.Provider>,
    );
    await act(settle);

    // Click "Stay on previous version": must call appMigrationRevertCode, NEVER canvasStep or restoreCheckpoint.
    await user.click(screen.getByRole("button", { name: "Stay on previous version" }));
    await act(settle);
    expect(appMigrationRevertCode).toHaveBeenCalledWith(TAB_ID);
    expect(canvasStep).not.toHaveBeenCalled();
    expect(appMigrationRestoreCheckpoint).not.toHaveBeenCalled();

    // Trigger huge migration error and click "Ask agent to fix": prefill text stays safely below MAX_MESSAGE.
    await user.click(screen.getByRole("button", { name: "Dry run" }));
    await act(settle);
    await user.click(screen.getByRole("button", { name: "Ask agent to fix" }));
    await act(settle);
    expect(chatPrefill).toHaveBeenCalledTimes(1);
    const prefillArg = chatPrefill.mock.calls[0]![0] as { text: string };
    expect(prefillArg.text.length).toBeLessThan(MAX_MESSAGE);
    expect(prefillArg.text).toContain("[truncated]");

    // Open Console -> Files -> delete checkpoint button confirms and calls appMigrationDeleteCheckpoint.
    await user.click(screen.getByRole("button", { name: "Console" }));
    await act(settle);
    await user.click(screen.getByRole("tab", { name: "Files" }));
    await act(settle);
    await user.click(
      screen.getByRole("button", { name: "Delete checkpoint Before migration v1 -> v2" }),
    );
    await act(settle);
    await user.click(screen.getByRole("button", { name: "Delete checkpoint" }));
    await act(settle);
    expect(appMigrationDeleteCheckpoint).toHaveBeenCalledWith({
      tabId: TAB_ID,
      checkpointId: 9,
    });
    // After delete returned canRevertToMatchedCode: false, "Stay on previous version" is hidden.
    expect(screen.queryByRole("button", { name: "Stay on previous version" })).toBeNull();
  });

  test("ChatPanel prefill appends to an existing typed draft instead of wiping it", async () => {
    const user = userEvent.setup();
    let draftListener: ((text: string) => void) | undefined;
    const chatState: ChatState = {
      target: { tabId: TAB_ID, cardId: CARD_ID },
      harness: "claude",
      running: false,
      items: [],
    };
    Object.assign(window, {
      scopeChat: {
        state: vi.fn().mockResolvedValue(chatState),
        send: vi.fn().mockResolvedValue(undefined),
        approve: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        undoTurn: vi.fn().mockResolvedValue(undefined),
        hide: vi.fn().mockResolvedValue(undefined),
        onState: vi.fn(() => () => {}),
        onDraft: vi.fn((listener: (text: string) => void) => {
          draftListener = listener;
          return () => {
            draftListener = undefined;
          };
        }),
      },
    });

    render(<ChatPanel />);
    await act(settle);

    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Message");
    await user.type(textarea, "My existing notes");
    expect(textarea.value).toBe("My existing notes");

    await act(async () => {
      draftListener?.("Fix the data migration from v1 to v2.");
      await settle();
    });
    expect(textarea.value).toBe("My existing notes\n\nFix the data migration from v1 to v2.");
  });
});
