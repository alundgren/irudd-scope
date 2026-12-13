import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type {
  AppCapabilityLogEntry,
  AppVfsChangedEvent,
  AppVfsDeletedChangedEvent,
} from "../../apps/desktop/src/capabilities/contract.ts";
import type {
  VfsDeletedEntry,
  VfsEntry,
  VfsRevision,
} from "../../apps/desktop/src/capabilities/vfs/types.ts";
import type {
  CanvasSnapshot,
  CardContent,
} from "../../apps/desktop/src/canvas-records/contract.ts";
import { AppDebugConsole } from "../../apps/desktop/src/plugins/app/debug-console.tsx";
import {
  applyVfsChangeEvent,
  buildActivityRows,
  vfsPreviewKind,
  type AppRuntimeError,
  type AppUiDriveEvent,
  type AppUiSnapshotItem,
} from "../../apps/desktop/src/plugins/app/debug-console-model.ts";
import { appTabState, type AppTabState } from "../../apps/desktop/src/plugins/app/contract.ts";
import { AppView } from "../../apps/desktop/src/plugins/app/view.tsx";
import type { TabContext } from "../../apps/desktop/src/plugins/api.ts";
import { SettingsContext } from "../../apps/desktop/src/renderer/settings-context.tsx";
import type { Tab, TabState } from "../../apps/desktop/src/workspace/contract.ts";

const TAB_ID = "00000000-0000-4000-8000-000000000042";
const GROUP_ID = "00000000-0000-4000-8000-000000000001";
const encoder = new TextEncoder();

function makeLog(
  overrides: Partial<AppCapabilityLogEntry> & { id: number },
): AppCapabilityLogEntry {
  return {
    tabId: TAB_ID,
    createdAt: 1_700_000_000_000 + overrides.id * 1000,
    actor: "app",
    capability: "vfs",
    method: "write",
    args: { ref: "/notes.md", byteLength: 12 },
    durationMs: 4,
    status: "ok",
    detail: null,
    causeId: null,
    ...overrides,
  };
}

describe("debug console model helpers", () => {
  test("hides routine reads by default, keeps denied/error reads visible, and collapses consecutive identical reads", () => {
    const entries: AppCapabilityLogEntry[] = [
      makeLog({ id: 7, actor: "app", capability: "vfs", method: "read", args: { ref: "/a.md" } }),
      makeLog({ id: 6, actor: "app", capability: "vfs", method: "read", args: { ref: "/a.md" } }),
      makeLog({ id: 5, actor: "app", capability: "vfs", method: "read", args: { ref: "/a.md" } }),
      makeLog({
        id: 4,
        actor: "agent:claude",
        capability: "vfs",
        method: "vfs_write",
        args: { path: "/b.md" },
      }),
      makeLog({
        id: 3,
        actor: "app",
        capability: "vfs",
        method: "read",
        status: "denied",
        detail: 'Capability "vfs" is turned off.',
      }),
      makeLog({
        id: 2,
        actor: "model:fast",
        capability: "external-links",
        method: "open",
        status: "error",
        detail: "Blocked",
      }),
      makeLog({
        id: 1,
        actor: "person",
        capability: "vfs",
        method: "grant",
        args: { enabled: true },
      }),
    ];

    const defaultView = buildActivityRows(entries, {
      kind: "all",
      actor: "all",
      capability: "all",
      showReads: false,
    });
    expect(defaultView.hiddenReadCount).toBe(3);
    // Denied read (id 3), write (id 4), error (id 2), and grant (id 1) remain visible!
    expect(defaultView.rows.map((r) => r.entry.id)).toEqual([4, 3, 2, 1]);

    const withReads = buildActivityRows(entries, {
      kind: "all",
      actor: "all",
      capability: "all",
      showReads: true,
    });
    expect(withReads.hiddenReadCount).toBe(0);
    expect(withReads.rows[0]).toMatchObject({ entry: { id: 7 }, count: 3, routineRead: true });
    expect(withReads.rows.map((r) => r.entry.id)).toEqual([7, 4, 3, 2, 1]);

    const onlyIssues = buildActivityRows(entries, {
      kind: "issues",
      actor: "all",
      capability: "all",
      showReads: false,
    });
    expect(onlyIssues.rows.map((r) => r.entry.id)).toEqual([3, 2]);

    const onlyAgent = buildActivityRows(entries, {
      kind: "all",
      actor: "agent",
      capability: "all",
      showReads: true,
    });
    expect(onlyAgent.rows.map((r) => r.entry.id)).toEqual([4]);

    const onlyModel = buildActivityRows(entries, {
      kind: "all",
      actor: "model",
      capability: "all",
      showReads: true,
    });
    expect(onlyModel.rows.map((r) => r.entry.id)).toEqual([2]);
  });

  test("maps HTML and SVG VFS files strictly to source text preview so untrusted HTML never runs unsandboxed", () => {
    expect(vfsPreviewKind("/index.html", encoder.encode("<script>alert(1)</script>"))).toEqual({
      kind: "text",
      mediaType: "text/plain",
      editable: true,
    });
    expect(vfsPreviewKind("/icon.svg", encoder.encode("<svg onload=alert(1)></svg>"))).toEqual({
      kind: "text",
      mediaType: "text/plain",
      editable: true,
    });
    expect(vfsPreviewKind("/readme.md", encoder.encode("# Hello"))).toEqual({
      kind: "markdown",
      mediaType: "text/markdown",
      editable: true,
    });
    expect(vfsPreviewKind("/photo.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toEqual({
      kind: "image",
      mediaType: "image/png",
      editable: false,
    });
    expect(vfsPreviewKind("/blob.bin", new Uint8Array([0, 1, 2, 3]))).toEqual({
      kind: "binary",
      mediaType: "application/octet-stream",
      editable: false,
    });
  });

  test("applies live VFS change events incrementally and requests reload on sequence gaps or folder moves", () => {
    const fileA: VfsEntry = {
      id: 1,
      parent: null,
      path: "/a.txt",
      name: "a.txt",
      folder: false,
      size: 5,
      version: 1,
      modified: 100,
    };
    const afterCreate = applyVfsChangeEvent(
      { seq: 0, entries: [] },
      { seq: 1, change: { kind: "created", entry: fileA } },
    );
    expect(afterCreate.needsReload).toBe(false);
    expect(afterCreate.entries).toEqual([fileA]);

    const gap = applyVfsChangeEvent(afterCreate, {
      seq: 5,
      change: { kind: "deleted", id: 1, path: "/a.txt", folder: false },
    });
    expect(gap.needsReload).toBe(true);
  });
});

describe("AppDebugConsole component tabs", () => {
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

  test("Activity tab streams live entries, filters by status/actor/capability, collapses reads, and expands row details", async () => {
    const user = userEvent.setup();
    let logListener: ((entry: AppCapabilityLogEntry) => void) | null = null;
    const initialLogs: AppCapabilityLogEntry[] = [
      makeLog({
        id: 4,
        actor: "app",
        capability: "vfs",
        method: "read",
        args: { ref: "/data.json" },
      }),
      makeLog({
        id: 3,
        actor: "app",
        capability: "vfs",
        method: "read",
        args: { ref: "/data.json" },
      }),
      makeLog({
        id: 2,
        actor: "agent:claude",
        capability: "vfs",
        method: "vfs_write",
        args: { path: "/notes.md" },
        causeId: "turn-99",
        durationMs: 17,
      }),
      makeLog({
        id: 1,
        actor: "app",
        capability: "external-links",
        method: "open",
        args: { url: "https://example.com" },
        status: "denied",
        detail: "Denied by person.",
        durationMs: 2,
      }),
    ];

    Object.assign(window, {
      scope: {
        appCapabilityLog: vi.fn().mockResolvedValue(initialLogs),
        onAppCapabilityLogEntry: vi.fn((cb: (entry: AppCapabilityLogEntry) => void) => {
          logListener = cb;
          return () => {
            logListener = null;
          };
        }),
      },
    });

    render(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted={false}
        currentScreen="home"
        errors={[]}
        driveEvents={[]}
        onClearErrors={vi.fn()}
        onRequestSnapshot={vi.fn().mockResolvedValue([])}
        onClose={vi.fn()}
      />,
    );
    await settle();

    // Files tab must be hidden when vfs is not granted.
    expect(screen.queryByRole("tab", { name: "Files" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Activity" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "UI & Errors" })).toBeTruthy();

    // Routine reads are hidden by default; write + denied are visible.
    expect(screen.getByText("vfs.vfs_write")).toBeTruthy();
    expect(screen.getByText("external-links.open")).toBeTruthy();
    expect(screen.queryByText("vfs.read")).toBeNull();

    // Live pushed entry appears immediately without polling.
    await act(async () => {
      logListener?.(
        makeLog({
          id: 5,
          actor: "person",
          capability: "vfs",
          method: "restore",
          args: { id: 12 },
          durationMs: 9,
        }),
      );
    });
    expect(screen.getByText("vfs.restore")).toBeTruthy();

    // Toggle Show reads -> reveals collapsed read row with ×2 badge.
    await user.click(screen.getByRole("button", { name: /Show reads/i }));
    await settle();
    expect(screen.getByText("vfs.read")).toBeTruthy();
    expect(screen.getByText("×2")).toBeTruthy();

    // Expand agent write row -> shows causeId, actor, duration, args JSON.
    const writeRowButton = screen.getByRole("button", { name: /vfs\.vfs_write/ });
    await user.click(writeRowButton);
    await settle();
    expect(screen.getByText("turn-99")).toBeTruthy();
    expect(screen.getByText("agent:claude")).toBeTruthy();

    // Filter by Denied / Errors.
    await user.click(screen.getByRole("radio", { name: "Denied / Errors" }));
    await settle();
    expect(screen.getByText("external-links.open")).toBeTruthy();
    expect(screen.queryByText("vfs.vfs_write")).toBeNull();

    // Reset status to All, filter by By You.
    await user.click(screen.getByRole("radio", { name: "All" }));
    await user.click(screen.getByRole("radio", { name: "By You" }));
    await settle();
    expect(screen.getByText("vfs.restore")).toBeTruthy();
    expect(screen.queryByText("external-links.open")).toBeNull();
  });

  test("Files tab renders live tree, previews HTML safely as text, edits with ifVersion conflict detection, shows history, and restores deleted files", async () => {
    const user = userEvent.setup();
    let vfsChangeListener: ((event: AppVfsChangedEvent) => void) | null = null;
    let vfsDeleteListener: ((event: AppVfsDeletedChangedEvent) => void) | null = null;

    let entries: VfsEntry[] = [
      {
        id: 1,
        parent: null,
        path: "/page.html",
        name: "page.html",
        folder: false,
        size: 24,
        version: 1,
        modified: 1_700_000_000_000,
      },
    ];
    const contents = new Map<number, Uint8Array>([
      [1, encoder.encode("<h1>Hello</h1><script>boom()</script>")],
    ]);
    let deletes: VfsDeletedEntry[] = [
      {
        id: 9,
        deleteRevisionId: 4,
        path: "/old.md",
        name: "old.md",
        folder: false,
        size: 10,
        deletedAt: 1_700_000_001_000,
        author: "app",
        itemCount: 1,
      },
    ];
    const revisions: VfsRevision[] = [
      {
        id: 1,
        entryId: 1,
        author: "app",
        action: "create",
        path: "/page.html",
        fromPath: null,
        contentId: 1,
        replacedId: null,
        createdAt: 1_700_000_000_000,
      },
      {
        id: 2,
        entryId: 1,
        author: "person",
        action: "write",
        path: "/page.html",
        fromPath: null,
        contentId: 2,
        replacedId: 1,
        createdAt: 1_700_000_002_000,
      },
    ];

    const appVfsApply = vi.fn(
      async ({ ops }: { tabId: string; ops: Record<string, unknown>[] }) => {
        const op = ops[0]!;
        if (op.op === "write" && op.ifVersion === 1) {
          return {
            ok: false,
            code: "VersionConflict",
            path: "/page.html",
            error: 'Version conflict for "/page.html": expected 1, found 2.',
          };
        }
        if (op.op === "restore" && op.id === 9) {
          const restored: VfsEntry = {
            id: 9,
            parent: null,
            path: "/old.md",
            name: "old.md",
            folder: false,
            size: 10,
            version: 1,
            modified: 1_700_000_003_000,
          };
          entries = [...entries, restored];
          deletes = [];
          return {
            ok: true,
            result: { seq: 2, results: [restored], changes: [], deletesChanged: true },
          };
        }
        return {
          ok: true,
          result: { seq: 2, results: [entries[0]], changes: [], deletesChanged: false },
        };
      },
    );

    Object.assign(window, {
      scope: {
        appCapabilityLog: vi.fn().mockResolvedValue([]),
        onAppCapabilityLogEntry: vi.fn(() => () => {}),
        appVfsSnapshot: vi.fn(async () => ({ ok: true, result: { seq: 1, entries } })),
        appVfsRecentDeletes: vi.fn(async () => ({ ok: true, result: deletes })),
        appVfsRead: vi.fn(async ({ ref }: { ref: { id: number } }) => {
          const entry = entries.find((item) => item.id === ref.id)!;
          return {
            ok: true,
            result: { entry, bytes: contents.get(entry.id) ?? new Uint8Array(0) },
          };
        }),
        appVfsHistory: vi.fn(async () => ({ ok: true, result: revisions })),
        appVfsApply,
        appVfsExport: vi.fn().mockResolvedValue({ ok: true, exported: true }),
        onAppVfsChanged: vi.fn((cb: (event: AppVfsChangedEvent) => void) => {
          vfsChangeListener = cb;
          return () => {
            vfsChangeListener = null;
          };
        }),
        onAppVfsDeletedChanged: vi.fn((cb: (event: AppVfsDeletedChangedEvent) => void) => {
          vfsDeleteListener = cb;
          return () => {
            vfsDeleteListener = null;
          };
        }),
      },
    });

    const { container } = render(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted
        initialSection="files"
        currentScreen="home"
        errors={[]}
        driveEvents={[]}
        onClearErrors={vi.fn()}
        onRequestSnapshot={vi.fn().mockResolvedValue([])}
        onClose={vi.fn()}
      />,
    );
    await settle();

    // Live VFS event adds a new file immediately to the tree.
    await act(async () => {
      vfsChangeListener?.({
        tabId: TAB_ID,
        event: {
          seq: 2,
          change: {
            kind: "created",
            entry: {
              id: 2,
              parent: null,
              path: "/live.txt",
              name: "live.txt",
              folder: false,
              size: 4,
              version: 1,
              modified: 1_700_000_004_000,
            },
          },
        },
      });
    });
    expect(screen.getByText("live.txt")).toBeTruthy();

    // Select HTML file -> rendered as source text, NEVER inside an iframe!
    await user.click(screen.getByRole("button", { name: /page\.html/ }));
    await settle();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector(".app-console-vfs-preview")?.textContent).toContain(
      "<script>boom()</script>",
    );

    // Open History -> displays revisions with author attribution.
    await user.click(screen.getByRole("button", { name: "History" }));
    await settle();
    const historyAside = screen.getByLabelText("File revision history");
    expect(within(historyAside).getByText("write")).toBeTruthy();
    expect(within(historyAside).getByText("You")).toBeTruthy();
    expect(within(historyAside).getByText("create")).toBeTruthy();

    // Edit inline and trigger VersionConflict on Save.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByLabelText("Edit file contents");
    await user.clear(editor);
    await user.type(editor, "updated");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Version conflict");
    expect(appVfsApply).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: TAB_ID,
        ops: [expect.objectContaining({ op: "write", ref: "/page.html", ifVersion: 1 })],
      }),
    );

    // One-click Restore from Recently deleted.
    await user.click(screen.getByRole("button", { name: "Restore /old.md" }));
    await settle();
    expect(appVfsApply).toHaveBeenCalledWith({
      tabId: TAB_ID,
      ops: [{ op: "restore", id: 9 }],
    });
    await act(async () => {
      vfsDeleteListener?.({ tabId: TAB_ID });
    });
    expect(screen.getByText("old.md")).toBeTruthy();
  });

  test("UI & Errors tab displays runtime errors, active screen, ui-sdk snapshot with confirm marker, and drive trace", async () => {
    const user = userEvent.setup();
    const onClearErrors = vi.fn();
    const snapshotItems: AppUiSnapshotItem[] = [
      {
        ref: "c1",
        component: "button",
        label: "Delete all",
        actions: ["press"],
        confirm: "Deletes every saved note",
      },
      {
        ref: "c2",
        component: "switch",
        label: "Auto-sync",
        checked: true,
        actions: ["setChecked"],
      },
    ];
    const onRequestSnapshot = vi.fn().mockResolvedValue(snapshotItems);
    const errors: AppRuntimeError[] = [
      {
        id: "err-1",
        timestamp: 1_700_000_000_000,
        source: "Main frame",
        message: "ReferenceError: missingVar is not defined",
      },
    ];
    const driveEvents: AppUiDriveEvent[] = [
      {
        id: "drv-1",
        timestamp: 1_700_000_001_000,
        actor: "agent:claude",
        tool: "ui_act",
        action: "setChecked",
        ref: "c2",
        status: "ok",
        detail: "checked=true",
      },
    ];

    Object.assign(window, {
      scope: {
        appCapabilityLog: vi.fn().mockResolvedValue([]),
        onAppCapabilityLogEntry: vi.fn(() => () => {}),
      },
    });

    render(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted={false}
        initialSection="ui"
        currentScreen="settings"
        errors={errors}
        driveEvents={driveEvents}
        onClearErrors={onClearErrors}
        onRequestSnapshot={onRequestSnapshot}
        onClose={vi.fn()}
      />,
    );
    await settle();

    expect(screen.getByText("UI & Errors (1)")).toBeTruthy();
    expect(screen.getByText("ReferenceError: missingVar is not defined")).toBeTruthy();
    expect(screen.getByText("settings")).toBeTruthy();
    const componentsList = screen.getByLabelText("ui-sdk components");
    expect(within(componentsList).getByText("c1")).toBeTruthy();
    expect(within(componentsList).getByText("Delete all")).toBeTruthy();
    expect(within(componentsList).getByText(/Confirm: Deletes every saved note/)).toBeTruthy();
    expect(within(componentsList).getByText(/checked=true/)).toBeTruthy();
    expect(screen.getByText(/ui_act: setChecked \(c2\)/)).toBeTruthy();

    // Refresh snapshot button re-queries the live frame.
    await user.click(screen.getByRole("button", { name: "Refresh snapshot" }));
    await settle();
    expect(onRequestSnapshot).toHaveBeenCalledTimes(2);

    // Clear button invokes onClearErrors.
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClearErrors).toHaveBeenCalledTimes(1);
  });

  test("AppView toggles Console via toolbar and Cmd+K event and closes it automatically in fullscreen viewing", async () => {
    const user = userEvent.setup();
    const cardId = "app00009";
    const content: CardContent = {
      m1: { type: "meta", defaultScreen: "home", viewport: "fit" },
      s1: { type: "screen", name: "home", title: "Home", order: "a", html: "<h1>Home</h1>" },
    };
    const snapshot: CanvasSnapshot = {
      board: {
        version: 0,
        cards: {
          [cardId]: { type: "prototype", title: "Demo", x: 0, y: 0, w: 400, h: 300, z: "a" },
        },
      },
      cards: { [cardId]: { type: "prototype", typeVersion: 1, version: 1, content } },
      history: { [cardId]: { canUndo: false, canRedo: false } },
    };

    Object.assign(window, {
      scope: {
        platform: "linux",
        canvasRead: vi.fn().mockResolvedValue(snapshot),
        canvasChange: vi.fn(),
        canvasStep: vi.fn(),
        canvasIds: vi.fn().mockResolvedValue(["id000001"]),
        canvasChatPanel: vi.fn().mockResolvedValue({ width: 360, hidden: true }),
        saveCanvasChatPanel: vi.fn().mockResolvedValue(undefined),
        onCanvasChatPanel: vi.fn(() => () => {}),
        onCanvasChanged: vi.fn(() => () => {}),
        chatLayout: vi.fn().mockResolvedValue(undefined),
        appCapabilities: vi.fn().mockResolvedValue({
          tabId: TAB_ID,
          grants: {
            "external-links": { enabled: true, config: {}, updatedAt: null },
            windows: { enabled: true, config: {}, updatedAt: null },
            vfs: { enabled: false, config: {}, updatedAt: null },
          },
        }),
        setAppCapability: vi.fn(),
        appCapabilityLog: vi.fn().mockResolvedValue([]),
        onAppCapabilityLogEntry: vi.fn(() => () => {}),
        registerAppFrame: vi.fn().mockResolvedValue(undefined),
        unregisterAppFrame: vi.fn().mockResolvedValue(undefined),
        invokeAppCapability: vi.fn().mockResolvedValue({ ok: true, result: null }),
        confirmAppCapability: vi.fn().mockResolvedValue({ ok: true, result: null }),
        onAppCapabilitiesChanged: vi.fn(() => () => {}),
        onAppVfsChanged: vi.fn(() => () => {}),
        onAppVfsDeletedChanged: vi.fn(() => () => {}),
      },
    });

    function Harness({ viewing = false }: { viewing?: boolean }) {
      const [state, setState] = useState<AppTabState>(() => appTabState(cardId, "edit"));
      const tab: Tab = { id: TAB_ID, groupId: GROUP_ID, type: "app", title: "Demo", state };
      const ctx: TabContext = {
        tabId: TAB_ID,
        groupId: GROUP_ID,
        events: { emit: () => {}, on: () => () => {} },
        updateState: (next: TabState) => setState(next as AppTabState),
        updateOverlayPosition: () => {},
        onBeforeClose: () => () => {},
        rename: () => {},
        close: () => {},
        onEscape: () => () => {},
      };
      return (
        <SettingsContext.Provider
          value={{ settings: { cardChatEnabled: false } as never, openSettings: () => {} }}
        >
          <AppView tab={tab} active viewing={viewing} context={ctx} />
        </SettingsContext.Provider>
      );
    }

    const { rerender } = render(<Harness />);
    await settle();

    // Open Console from Edit-mode toolbar button.
    await user.click(screen.getByRole("button", { name: "Console" }));
    await settle();
    expect(screen.getByLabelText("Debug Console")).toBeTruthy();

    // Entering fullscreen View/Present closes Console automatically.
    rerender(<Harness viewing />);
    await settle();
    expect(screen.queryByLabelText("Debug Console")).toBeNull();

    // Exiting fullscreen keeps Console closed until toggled again; Cmd+K toggle opens it even in Use mode.
    rerender(<Harness viewing={false} />);
    await settle();
    expect(screen.queryByLabelText("Debug Console")).toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("scope:app-toggle-console", { detail: { tabId: TAB_ID, open: true } }),
      );
    });
    await settle();
    expect(screen.getByLabelText("Debug Console")).toBeTruthy();

    // Close button inside Console closes it cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Close Console" }));
    await settle();
    expect(screen.queryByLabelText("Debug Console")).toBeNull();
  });
});
