import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type {
  AppCapabilityLogEntry,
  AppCommand,
  AppEvent,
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
import { ConsoleActivityTab } from "../../apps/desktop/src/plugins/app/console-activity-tab.tsx";
import { AppDebugConsole } from "../../apps/desktop/src/plugins/app/debug-console.tsx";
import {
  applyVfsChangeEvent,
  buildActivityRows,
  formatComponentState,
  formatRuntimeErrorMessage,
  MAX_PREVIEW_IMAGE_BYTES,
  MAX_PREVIEW_TEXT_BYTES,
  MAX_RUNTIME_ERROR_MESSAGE_CHARS,
  parseUiSnapshotItems,
  vfsPreviewKind,
  type AppRuntimeError,
  type AppUiSnapshotItem,
} from "../../apps/desktop/src/plugins/app/debug-console-model.ts";
import { appTabState, type AppTabState } from "../../apps/desktop/src/plugins/app/contract.ts";
import { AppView } from "../../apps/desktop/src/plugins/app/view.tsx";
import type { TabCommand, TabContext } from "../../apps/desktop/src/plugins/api.ts";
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
    // Collapsed read row is keyed by the oldest entry ID in the run (5) so expanding stays stable.
    expect(withReads.rows[0]).toMatchObject({
      key: "5",
      entry: { id: 7 },
      count: 3,
      routineRead: true,
    });
    expect(withReads.rows.map((r) => r.entry.id)).toEqual([7, 4, 3, 2, 1]);

    // Adding a newer repeat (id 8) keeps the exact same row key ("5") and bumps count to 4.
    const withNewRepeat = buildActivityRows(
      [
        makeLog({ id: 8, actor: "app", capability: "vfs", method: "read", args: { ref: "/a.md" } }),
        ...entries,
      ],
      { kind: "all", actor: "all", capability: "all", showReads: true },
    );
    expect(withNewRepeat.rows[0]).toMatchObject({
      key: "5",
      entry: { id: 8 },
      count: 4,
      routineRead: true,
    });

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

  test("validates untrusted prototype:snapshot payloads and bounds runtime error messages", () => {
    expect(parseUiSnapshotItems(null)).toEqual([]);
    expect(parseUiSnapshotItems("not-an-array")).toEqual([]);

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;

    const parsed = parseUiSnapshotItems([
      null,
      undefined,
      42,
      "bad",
      [],
      { ref: "missing-component" },
      { component: "button" },
      { ref: "   ", component: "button" },
      {
        ref: "c1",
        component: "input",
        label: { nested: true },
        section: 123,
        confirm: ["bad"],
        actions: ["setValue", 99, null, { bad: true }],
        value: "x".repeat(500),
        circular,
        count: 10n,
      },
      {
        ref: "c2",
        component: "button",
        label: "Save",
        section: "Toolbar",
        confirm: "Saves changes",
        actions: ["press"],
        checked: true,
      },
    ]);

    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      ref: "c1",
      component: "input",
      actions: ["setValue"],
      count: "10",
    });
    expect(parsed[0]!.label).toBeUndefined();
    expect(parsed[0]!.section).toBeUndefined();
    expect(parsed[0]!.confirm).toBeUndefined();
    expect(String(parsed[0]!.value).length).toBeLessThanOrEqual(200);
    // Formatting state for circular/huge values never throws and stays bounded.
    const stateText = formatComponentState(parsed[0]!);
    expect(stateText.length).toBeLessThanOrEqual(400);
    expect(parsed[1]).toEqual({
      ref: "c2",
      component: "button",
      label: "Save",
      section: "Toolbar",
      confirm: "Saves changes",
      actions: ["press"],
      checked: true,
    });

    const capped = formatRuntimeErrorMessage("E".repeat(5_000));
    expect(capped.length).toBe(MAX_RUNTIME_ERROR_MESSAGE_CHARS);
    expect(capped.endsWith("…")).toBe(true);
    expect(formatRuntimeErrorMessage(undefined)).toBe("Unknown error");
    expect(formatRuntimeErrorMessage(circular)).toBe("[object Object]");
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

    let appEventListener: ((event: AppEvent) => void) | null = null;
    logListener = (entry) => appEventListener?.({ type: "capability-log-entry", entry });
    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn(async (cmd: AppCommand) => {
            if (cmd.action === "capability-log") return initialLogs;
            return undefined;
          }),
          onEvent: vi.fn((cb: (event: AppEvent) => void) => {
            appEventListener = cb;
            return () => {
              appEventListener = null;
            };
          }),
          invokeCapability: vi.fn(),
        },
      },
    });

    render(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted={false}
        currentScreen="home"
        errors={[]}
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

    // Toggle Show reads -> reveals collapsed read row with ×2 badge, and expanding it
    // stays expanded even as another identical read arrives live at the top of the run.
    await user.click(screen.getByRole("button", { name: /Show reads/i }));
    await settle();
    expect(screen.getByText("vfs.read")).toBeTruthy();
    expect(screen.getByText("×2")).toBeTruthy();
    const readRowButton = screen.getByRole("button", { name: /vfs\.read/ });
    await user.click(readRowButton);
    await settle();
    expect(readRowButton.getAttribute("aria-expanded")).toBe("true");
    // Stream a consecutive identical read (id 4.5 isn't realistic; stream two reads at id 6 & 7
    // or verify before a non-read entry, or test expanding the new top run).
    // Here id 5 (restore) is already newest, so stream id 6 & 7 as a new consecutive read run,
    // expand it at ×2, then stream id 8 and verify it stays expanded at ×3!
    await act(async () => {
      logListener?.(
        makeLog({
          id: 6,
          actor: "app",
          capability: "vfs",
          method: "read",
          args: { ref: "/top.json" },
        }),
      );
      logListener?.(
        makeLog({
          id: 7,
          actor: "app",
          capability: "vfs",
          method: "read",
          args: { ref: "/top.json" },
        }),
      );
    });
    const topReadButton = screen.getByRole("button", { name: /\/top\.json/ });
    await user.click(topReadButton);
    await settle();
    expect(topReadButton.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      logListener?.(
        makeLog({
          id: 8,
          actor: "app",
          capability: "vfs",
          method: "read",
          args: { ref: "/top.json" },
        }),
      );
    });
    expect(screen.getByText("×3")).toBeTruthy();
    expect(screen.getByRole("button", { name: /\/top\.json/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );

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

    let snapshotSeq = 1;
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
          snapshotSeq = 3;
          return {
            ok: true,
            result: { seq: snapshotSeq, results: [restored], changes: [], deletesChanged: true },
          };
        }
        return {
          ok: true,
          result: { seq: 2, results: [entries[0]], changes: [], deletesChanged: false },
        };
      },
    );

    const appEventListeners = new Set<(event: AppEvent) => void>();
    vfsChangeListener = (payload) => {
      for (const listener of appEventListeners) {
        listener({ type: "vfs-changed", ...payload });
      }
    };
    vfsDeleteListener = (payload) => {
      for (const listener of appEventListeners) {
        listener({ type: "vfs-deleted-changed", ...payload });
      }
    };
    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn(async (cmd: AppCommand) => {
            switch (cmd.action) {
              case "capability-log":
              case "drive-trace-read":
                return [];
              case "vfs-snapshot":
                return { ok: true, result: { seq: snapshotSeq, entries } };
              case "vfs-recent-deletes":
                return { ok: true, result: deletes };
              case "vfs-read": {
                const ref = cmd.ref as { id: number };
                const entry = entries.find((item) => item.id === ref.id)!;
                return {
                  ok: true,
                  result: { entry, bytes: contents.get(entry.id) ?? new Uint8Array(0) },
                };
              }
              case "vfs-history":
                return { ok: true, result: revisions };
              case "vfs-apply":
                return appVfsApply({
                  tabId: cmd.tabId,
                  ops: cmd.ops as Record<string, unknown>[],
                });
              case "vfs-export":
                return { ok: true, exported: true };
              default:
                return undefined;
            }
          }),
          onEvent: vi.fn((cb: (event: AppEvent) => void) => {
            appEventListeners.add(cb);
            return () => {
              appEventListeners.delete(cb);
            };
          }),
          invokeCapability: vi.fn(),
        },
      },
    });

    const { container } = render(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted
        initialSection="files"
        currentScreen="home"
        errors={[]}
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

  test("Files tab reloads tree on folder rename, ignores stale-seq snapshots, skips oversized files, coalesces live writes, and prompts before discarding dirty edits", async () => {
    const user = userEvent.setup();
    let vfsChangeListener: ((event: AppVfsChangedEvent) => void) | null = null;

    const folderEntry: VfsEntry = {
      id: 10,
      parent: null,
      path: "/docs",
      name: "docs",
      folder: true,
      size: 0,
      version: 1,
      modified: 1_700_000_000_000,
    };
    const childEntry: VfsEntry = {
      id: 11,
      parent: 10,
      path: "/docs/note.txt",
      name: "note.txt",
      folder: false,
      size: 12,
      version: 1,
      modified: 1_700_000_000_000,
    };
    const secondFile: VfsEntry = {
      id: 12,
      parent: null,
      path: "/other.txt",
      name: "other.txt",
      folder: false,
      size: 5,
      version: 1,
      modified: 1_700_000_000_000,
    };
    const hugeBinary: VfsEntry = {
      id: 13,
      parent: null,
      path: "/archive.bin",
      name: "archive.bin",
      folder: false,
      size: MAX_PREVIEW_TEXT_BYTES + 1024,
      version: 1,
      modified: 1_700_000_000_000,
    };
    const hugeImage: VfsEntry = {
      id: 14,
      parent: null,
      path: "/banner.png",
      name: "banner.png",
      folder: false,
      size: MAX_PREVIEW_IMAGE_BYTES + 1024,
      version: 1,
      modified: 1_700_000_000_000,
    };
    const mediumImage: VfsEntry = {
      id: 15,
      parent: null,
      path: "/photo.png",
      name: "photo.png",
      folder: false,
      size: MAX_PREVIEW_TEXT_BYTES + 512,
      version: 1,
      modified: 1_700_000_000_000,
    };

    const initialEntries = [
      folderEntry,
      childEntry,
      secondFile,
      hugeBinary,
      hugeImage,
      mediumImage,
    ];
    let resolvePendingSnapshot: ((value: unknown) => void) | null = null;
    let snapshotCalls = 0;

    const appVfsSnapshot = vi.fn(async () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) {
        return { ok: true, result: { seq: 1, entries: initialEntries } };
      }
      // Second snapshot (triggered by folder rename) stays pending so we can verify stale-seq protection.
      return await new Promise((resolve) => {
        resolvePendingSnapshot = resolve;
      });
    });

    const appVfsRead = vi.fn(async ({ ref }: { ref: { id: number }; limit?: number }) => {
      const entry =
        ref.id === 11
          ? childEntry
          : ref.id === 12
            ? secondFile
            : ref.id === 15
              ? mediumImage
              : childEntry;
      const bytes =
        ref.id === 15
          ? new Uint8Array([0x89, 0x50, 0x4e, 0x47])
          : encoder.encode(ref.id === 12 ? "other" : "hello world!");
      return { ok: true, result: { entry, bytes } };
    });

    const appVfsApply = vi.fn(async () => ({
      ok: true,
      result: {
        seq: 10,
        results: [{ ...childEntry, version: 2 }],
        changes: [],
        deletesChanged: false,
      },
    }));

    const appEventListeners2 = new Set<(event: AppEvent) => void>();
    vfsChangeListener = (payload) => {
      for (const listener of appEventListeners2) {
        listener({ type: "vfs-changed", ...payload });
      }
    };
    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn(async (cmd: AppCommand) => {
            switch (cmd.action) {
              case "capability-log":
              case "drive-trace-read":
                return [];
              case "vfs-snapshot":
                return appVfsSnapshot();
              case "vfs-recent-deletes":
                return { ok: true, result: [] };
              case "vfs-read": {
                const { action: _action, ...rest } = cmd;
                return appVfsRead(rest as { ref: { id: number }; limit?: number });
              }
              case "vfs-history":
                return { ok: true, result: [] };
              case "vfs-apply":
                return appVfsApply();
              case "vfs-export":
                return { ok: true, exported: true };
              default:
                return undefined;
            }
          }),
          onEvent: vi.fn((cb: (event: AppEvent) => void) => {
            appEventListeners2.add(cb);
            return () => {
              appEventListeners2.delete(cb);
            };
          }),
          invokeCapability: vi.fn(),
        },
      },
    });

    render(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted
        initialSection="files"
        currentScreen="home"
        errors={[]}
        onClearErrors={vi.fn()}
        onRequestSnapshot={vi.fn().mockResolvedValue([])}
        onClose={vi.fn()}
      />,
    );
    await settle();
    expect(appVfsSnapshot).toHaveBeenCalledTimes(1);

    // 1. Folder rename synchronously triggers reload snapshot.
    await act(async () => {
      vfsChangeListener?.({
        tabId: TAB_ID,
        event: {
          seq: 2,
          change: {
            kind: "moved",
            fromPath: "/docs",
            entry: { ...folderEntry, path: "/guides", name: "guides", version: 2 },
          },
        },
      });
    });
    expect(appVfsSnapshot).toHaveBeenCalledTimes(2);

    // Resolve the rename snapshot at seq 2 -> tree updates to /guides/note.txt.
    const renamedFolder: VfsEntry = { ...folderEntry, path: "/guides", name: "guides", version: 2 };
    const renamedChild: VfsEntry = { ...childEntry, path: "/guides/note.txt" };
    await act(async () => {
      resolvePendingSnapshot?.({
        ok: true,
        result: {
          seq: 2,
          entries: [renamedFolder, renamedChild, secondFile, hugeBinary, hugeImage, mediumImage],
        },
      });
    });
    await settle();
    expect(screen.getByText("guides")).toBeTruthy();

    // 2. Stale-seq snapshot protection: trigger another reload (seq gap), then stream a newer event
    //    before resolving the older snapshot -> the older snapshot must NOT clobber the newer tree!
    let resolveStaleSnapshot: ((value: unknown) => void) | null = null;
    appVfsSnapshot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleSnapshot = resolve;
        }),
    );
    await act(async () => {
      // Gap from seq 2 -> seq 5 triggers a snapshot fetch.
      vfsChangeListener?.({
        tabId: TAB_ID,
        event: {
          seq: 5,
          change: { kind: "deleted", id: 999, path: "/ghost.txt", folder: false },
        },
      });
    });
    // A fresher snapshot resolves immediately at seq 6 with /fresh.txt.
    const freshFile: VfsEntry = {
      id: 20,
      parent: null,
      path: "/fresh.txt",
      name: "fresh.txt",
      folder: false,
      size: 4,
      version: 1,
      modified: 1_700_000_009_000,
    };
    appVfsSnapshot.mockResolvedValueOnce({
      ok: true,
      result: {
        seq: 6,
        entries: [
          renamedFolder,
          renamedChild,
          secondFile,
          hugeBinary,
          hugeImage,
          mediumImage,
          freshFile,
        ],
      },
    });
    await act(async () => {
      vfsChangeListener?.({
        tabId: TAB_ID,
        event: {
          seq: 6,
          change: { kind: "created", entry: freshFile },
        },
      });
    });
    await settle();
    expect(screen.getByText("fresh.txt")).toBeTruthy();

    // Now the older seq 3 snapshot resolves WITHOUT /fresh.txt -> must be ignored!
    await act(async () => {
      resolveStaleSnapshot?.({
        ok: true,
        result: {
          seq: 3,
          entries: [renamedFolder, renamedChild, secondFile, hugeBinary, hugeImage, mediumImage],
        },
      });
    });
    await settle();
    expect(screen.getByText("fresh.txt")).toBeTruthy();

    // 3. Oversized non-image (> 2 MiB) and image (> 8 MiB) skip appVfsRead entirely and offer Export.
    await user.click(screen.getByRole("button", { name: /archive\.bin/ }));
    await settle();
    expect(appVfsRead).not.toHaveBeenCalled();
    expect(screen.getByText(/File is too large to preview/i)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /banner\.png/ }));
    await settle();
    expect(appVfsRead).not.toHaveBeenCalled();
    expect(screen.getByText(/File is too large to preview/i)).toBeTruthy();

    // Image between 2 MiB and 8 MiB IS read with the 8 MiB image limit.
    await user.click(screen.getByRole("button", { name: /photo\.png/ }));
    await settle();
    expect(appVfsRead).toHaveBeenCalledWith({
      tabId: TAB_ID,
      ref: { id: 15 },
      limit: MAX_PREVIEW_IMAGE_BYTES,
    });

    // 4. Rapid live written events on the selected file coalesce into a single debounced read.
    appVfsRead.mockClear();
    await user.click(screen.getByRole("button", { name: /note\.txt/ }));
    await settle();
    expect(appVfsRead).toHaveBeenCalledTimes(1);
    expect(appVfsRead).toHaveBeenLastCalledWith({
      tabId: TAB_ID,
      ref: { id: 11 },
      limit: MAX_PREVIEW_TEXT_BYTES,
    });

    appVfsRead.mockClear();
    await act(async () => {
      for (let i = 0; i < 4; i++) {
        vfsChangeListener?.({
          tabId: TAB_ID,
          event: {
            seq: 7 + i,
            change: {
              kind: "written",
              entry: { ...renamedChild, version: 2 + i, size: 12 + i },
            },
          },
        });
      }
    });
    // Wait for debounce window (150ms) to elapse.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    await settle();
    expect(appVfsRead).toHaveBeenCalledTimes(1);

    // 5. Dirty edit guard: clicking another file while dirty shows Save & switch / Discard notice.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const editor = screen.getByLabelText("Edit file contents");
    await user.type(editor, " unsaved");
    await user.click(screen.getByRole("button", { name: /other\.txt/ }));
    await settle();

    // Still editing /guides/note.txt with unsaved draft intact!
    expect(screen.getByRole("alert").textContent).toContain("unsaved edits");
    expect((screen.getByLabelText("Edit file contents") as HTMLTextAreaElement).value).toContain(
      "unsaved",
    );

    // Discard and switch moves cleanly to /other.txt.
    await user.click(screen.getByRole("button", { name: "Discard and switch" }));
    await settle();
    expect(screen.queryByLabelText("Edit file contents")).toBeNull();
    expect(screen.getByText("other")).toBeTruthy();

    // Edit /other.txt and click Save and switch back to /guides/note.txt.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.type(screen.getByLabelText("Edit file contents"), " saved");
    await user.click(screen.getByRole("button", { name: /note\.txt/ }));
    await settle();
    await user.click(screen.getByRole("button", { name: "Save and switch" }));
    await settle();
    expect(appVfsApply).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("Edit file contents")).toBeNull();
  });

  test("UI & Errors tab displays runtime errors, validates snapshots, ignores out-of-order replies, and clears/refreshes on frame reload", async () => {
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
    let resolveFirst: ((items: AppUiSnapshotItem[]) => void) | null = null;
    const onRequestSnapshot = vi
      .fn<() => Promise<AppUiSnapshotItem[]>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce([
        // Includes malformed item alongside valid ones to verify host never crashes.
        null as unknown as AppUiSnapshotItem,
        ...snapshotItems,
      ])
      .mockResolvedValueOnce([
        {
          ref: "c3",
          component: "button",
          label: "Reloaded button",
          actions: ["press"],
        },
      ]);
    const errors: AppRuntimeError[] = [
      {
        id: "err-1",
        timestamp: 1_700_000_000_000,
        source: "Main frame",
        message: "ReferenceError: missingVar is not defined",
      },
    ];

    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn().mockResolvedValue([]),
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    const { rerender } = render(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted={false}
        initialSection="ui"
        currentScreen="home"
        frameKey="0:v1"
        frameReadyVersion={1}
        errors={errors}
        onClearErrors={onClearErrors}
        onRequestSnapshot={onRequestSnapshot}
        onClose={vi.fn()}
      />,
    );
    await settle();

    // Navigate to "settings" before the first snapshot settles -> second request supersedes first.
    rerender(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted={false}
        initialSection="ui"
        currentScreen="settings"
        frameKey="0:v1"
        frameReadyVersion={1}
        errors={errors}
        onClearErrors={onClearErrors}
        onRequestSnapshot={onRequestSnapshot}
        onClose={vi.fn()}
      />,
    );
    await settle();

    // Now resolve the stale first request late -> must NOT overwrite the newer snapshot!
    await act(async () => {
      resolveFirst?.([{ ref: "stale", component: "button", label: "Stale item", actions: [] }]);
    });
    await settle();

    expect(screen.getByText("UI & Errors (1)")).toBeTruthy();
    expect(screen.getByText("ReferenceError: missingVar is not defined")).toBeTruthy();
    expect(screen.getByText("settings")).toBeTruthy();
    // Speculative UI action trace must not be rendered.
    expect(screen.queryByLabelText("UI action trace")).toBeNull();
    const componentsList = screen.getByLabelText("ui-sdk components");
    expect(within(componentsList).queryByText("Stale item")).toBeNull();
    expect(within(componentsList).getByText("c1")).toBeTruthy();
    expect(within(componentsList).getByText("Delete all")).toBeTruthy();
    expect(within(componentsList).getByText(/Confirm: Deletes every saved note/)).toBeTruthy();
    expect(within(componentsList).getByText(/checked=true/)).toBeTruthy();

    // Frame reload clears stale snapshot immediately, then refreshes once frameReadyVersion bumps.
    rerender(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted={false}
        initialSection="ui"
        currentScreen="settings"
        frameKey="1:v1"
        frameReadyVersion={1}
        errors={errors}
        onClearErrors={onClearErrors}
        onRequestSnapshot={onRequestSnapshot}
        onClose={vi.fn()}
      />,
    );
    await settle();
    expect(screen.queryByText("Delete all")).toBeNull();
    expect(screen.getByText("Waiting for app frame…")).toBeTruthy();
    expect(onRequestSnapshot).toHaveBeenCalledTimes(2);

    rerender(
      <AppDebugConsole
        tabId={TAB_ID}
        vfsGranted={false}
        initialSection="ui"
        currentScreen="settings"
        frameKey="1:v1"
        frameReadyVersion={2}
        errors={errors}
        onClearErrors={onClearErrors}
        onRequestSnapshot={onRequestSnapshot}
        onClose={vi.fn()}
      />,
    );
    await settle();
    expect(onRequestSnapshot).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Reloaded button")).toBeTruthy();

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
        app: {
          command: vi.fn(async (cmd: AppCommand) => {
            switch (cmd.action) {
              case "capabilities-read":
                return {
                  tabId: TAB_ID,
                  grants: {
                    "external-links": { enabled: true, config: {}, updatedAt: null },
                    windows: { enabled: true, config: {}, updatedAt: null },
                    vfs: { enabled: false, config: {}, updatedAt: null },
                  },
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

    let latestCommands: readonly TabCommand[] = [];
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
        setTabCommands: (commands) => {
          latestCommands = commands;
        },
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
    expect(latestCommands.find((cmd) => cmd.id === "app-console")?.title).toBe("Close Console");

    // Entering fullscreen View/Present closes Console automatically and omits capabilities/console commands.
    rerender(<Harness viewing />);
    await settle();
    expect(screen.queryByLabelText("Debug Console")).toBeNull();
    expect(latestCommands.map((cmd) => cmd.id)).toEqual(["app-mode"]);

    // Exiting fullscreen keeps Console closed until toggled again; Cmd+K tab command opens it.
    rerender(<Harness viewing={false} />);
    await settle();
    expect(screen.queryByLabelText("Debug Console")).toBeNull();
    const openConsoleCommand = latestCommands.find((cmd) => cmd.id === "app-console");
    expect(openConsoleCommand?.title).toBe("Open Console");

    await act(async () => {
      openConsoleCommand?.onSelect();
    });
    await settle();
    expect(screen.getByLabelText("Debug Console")).toBeTruthy();

    // Close button inside Console closes it cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Close Console" }));
    await settle();
    expect(screen.queryByLabelText("Debug Console")).toBeNull();

    // Switching to Use mode and choosing "App capabilities" switches back to Edit and opens Capabilities.
    await act(async () => {
      latestCommands.find((cmd) => cmd.id === "app-mode")?.onSelect();
    });
    await settle();
    expect(latestCommands.find((cmd) => cmd.id === "app-mode")?.title).toBe("Edit app");
    await act(async () => {
      latestCommands.find((cmd) => cmd.id === "app-capabilities")?.onSelect();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    await settle();
    expect(screen.getByLabelText("App capabilities")).toBeTruthy();
  });

  test("Activity tab renders grouped ai.run details with model, tokens, cost, and linked calls by causeId", async () => {
    const user = userEvent.setup();
    const causeId = "ai-1234567890ab";
    const entries: AppCapabilityLogEntry[] = [
      {
        id: 2,
        tabId: TAB_ID,
        createdAt: 1_700_000_002_000,
        actor: "model:openai.gpt-4o-mini",
        capability: "ai",
        method: "run",
        args: {
          role: "fast",
          model: "openai/gpt-4o-mini",
          steps: 2,
          promptTokens: 30,
          completionTokens: 12,
          totalTokens: 42,
          costUsd: 0.0025,
          toolCallCount: 1,
          toolCalls: [{ step: 1, tool: "vfs_write", ok: true, durationMs: 14 }],
        },
        durationMs: 250,
        status: "ok",
        detail: null,
        causeId,
      },
      {
        id: 1,
        tabId: TAB_ID,
        createdAt: 1_700_000_001_000,
        actor: "model:openai.gpt-4o-mini",
        capability: "vfs",
        method: "vfs_write",
        args: { path: "/note.md", contentLength: 10 },
        durationMs: 14,
        status: "ok",
        detail: null,
        causeId,
      },
    ];
    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn(async (cmd: AppCommand) => {
            if (cmd.action === "capability-log") return entries;
            return undefined;
          }),
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    render(<ConsoleActivityTab tabId={TAB_ID} />);
    const runRow = await screen.findByRole("button", { name: /ai\.run/ });
    expect(runRow.textContent).toContain("openai/gpt-4o-mini");
    expect(runRow.textContent).toContain("2 steps");
    expect(runRow.textContent).toContain("$0.0025");

    await user.click(runRow);
    const tabEl = screen.getByTestId("console-activity-tab");
    expect(tabEl.textContent).toContain(causeId);
    expect(tabEl.textContent).toContain("42 (30 in / 12 out)");
    expect(tabEl.textContent).toContain("vfs.vfs_write (ok)");
  });
});
