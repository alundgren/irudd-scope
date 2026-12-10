import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { FolderListing } from "@irudd-scope/protocol/folder";
import type { TabContext } from "../../apps/desktop/src/plugins/api.ts";
import {
  FOLDER_TAB_TYPE,
  folderTabState,
  type FolderTransfer,
} from "../../apps/desktop/src/plugins/folder/contract.ts";
import { FolderSearch } from "../../apps/desktop/src/plugins/folder/find-panel.tsx";
import {
  ClashQuestion,
  FolderTransfers,
} from "../../apps/desktop/src/plugins/folder/transfers.tsx";
import { FolderTree, folderRows } from "../../apps/desktop/src/plugins/folder/tree.tsx";
import { FolderView } from "../../apps/desktop/src/plugins/folder/view.tsx";
import type { Tab } from "../../apps/desktop/src/workspace/contract.ts";

const agent = createAgent();

const ROOT_LISTING: FolderListing = {
  path: "",
  entries: [
    { name: "docs", path: "docs", kind: "directory", ignored: false },
    { name: "readme.md", path: "readme.md", kind: "file", ignored: false },
    { name: ".env", path: ".env", kind: "file", ignored: true },
  ],
  truncated: false,
};

const DOCS_LISTING: FolderListing = {
  path: "docs",
  entries: [{ name: "notes.md", path: "docs/notes.md", kind: "file", ignored: false }],
  truncated: false,
};

type TransferListener = (transfer: FolderTransfer) => void;

function installScopeMock() {
  const transferListeners = new Set<TransferListener>();
  const showFolderFileMenu = vi.fn().mockResolvedValue(undefined);
  const copyFolderPath = vi.fn().mockResolvedValue(undefined);
  const cancelFolderTransfer = vi.fn().mockResolvedValue(undefined);
  const folderSearch = vi.fn().mockResolvedValue({
    status: "ok",
    matches: [{ path: "docs/notes.md", line: 3, text: "hello workshop bench" }],
    truncated: false,
    cancelled: false,
  });
  const folderFilter = vi.fn().mockImplementation(async ({ text }: { text: string }) => ({
    status: "ok",
    state: "ready",
    matches: text
      ? [{ path: "docs/notes.md", ignored: false }].filter((m) =>
          m.path.toLowerCase().includes(text.toLowerCase()),
        )
      : [],
    truncated: false,
  }));
  const folderList = vi.fn().mockImplementation(async ({ path }: { path: string }) => {
    if (path === "") return { status: "ok", listing: ROOT_LISTING };
    if (path === "docs") return { status: "ok", listing: DOCS_LISTING };
    return { status: "missing", message: "missing" };
  });
  const folderRead = vi.fn().mockResolvedValue({
    bytes: new TextEncoder().encode("# Notes\n\nhello workshop bench\n"),
    size: 29,
    modifiedAt: 1_700_000_000_000,
  });

  const scope = {
    platform: "win32",
    remotes: vi.fn().mockResolvedValue([]),
    onRemotesChange: vi.fn().mockReturnValue(() => {}),
    onFolderTabOpened: vi.fn().mockReturnValue(() => {}),
    onFolderEvent: vi.fn().mockReturnValue(() => {}),
    onFolderTransfer: vi.fn().mockImplementation((listener: TransferListener) => {
      transferListeners.add(listener);
      return () => {
        transferListeners.delete(listener);
      };
    }),
    watchFolder: vi.fn().mockResolvedValue(undefined),
    unwatchFolder: vi.fn().mockResolvedValue(undefined),
    unwatchFolderAll: vi.fn().mockResolvedValue(undefined),
    folderList,
    folderFilter,
    folderSearch,
    cancelFolderSearch: vi.fn().mockResolvedValue(undefined),
    folderRead,
    folderFileVersion: vi.fn().mockResolvedValue({ status: "ok", version: "v1" }),
    saveFolderText: vi.fn().mockResolvedValue({ status: "saved", version: "v2" }),
    saveFolderFile: vi.fn().mockResolvedValue(undefined),
    copyFolderPath,
    showFolderFileMenu,
    cancelFolderTransfer,
    prepareFolderDrop: vi.fn().mockResolvedValue({ status: "failed", message: "none" }),
    discardFolderDrop: vi.fn().mockResolvedValue(undefined),
    startFolderDrop: vi.fn().mockResolvedValue({
      written: [],
      directories: [],
      clashes: [],
      cancelled: false,
      failed: false,
    }),
  };

  Object.defineProperty(window, "scope", {
    configurable: true,
    writable: true,
    value: scope,
  });

  return {
    scope,
    emitTransfer: (transfer: FolderTransfer) => {
      for (const listener of transferListeners) listener(transfer);
    },
  };
}

function makeTab(overrides?: Partial<Tab>): Tab {
  return {
    id: "tab-folder-1",
    type: FOLDER_TAB_TYPE,
    title: "App",
    groupId: "g1",
    state: folderTabState({ machineId: "local", path: "C:/work/app" }),
    ...overrides,
  } as Tab;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Folder plugin migrated UI controls", () => {
  test("FolderTree preserves styles, drag-and-drop live highlights, context menu, and failed retry", async () => {
    const { scope } = installScopeMock();
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const onRetry = vi.fn();
    const onDropFiles = vi.fn();

    const listings = new Map<string, FolderListing>([
      ["", ROOT_LISTING],
      ["docs", DOCS_LISTING],
    ]);
    const rows = folderRows(
      listings,
      new Set(["docs", "broken"]),
      "docs/notes.md",
      new Map([["broken", "failed"]]),
    );
    // Add broken directory into root listing so failed placeholder renders cleanly.
    const listingsWithBroken = new Map<string, FolderListing>([
      [
        "",
        {
          path: "",
          entries: [
            ...ROOT_LISTING.entries,
            { name: "broken", path: "broken", kind: "directory", ignored: false },
          ],
          truncated: false,
        },
      ],
      ["docs", DOCS_LISTING],
    ]);
    const rowsWithBroken = folderRows(
      listingsWithBroken,
      new Set(["docs", "broken"]),
      "docs/notes.md",
      new Map([["broken", "failed"]]),
    );
    expect(rows.length).toBeGreaterThan(0);

    render(
      <FolderTree
        tabId="tab-1"
        rows={rowsWithBroken}
        selected="docs/notes.md"
        unsaved={new Set(["docs/notes.md"])}
        revealCount={0}
        onToggle={onToggle}
        onSelect={onSelect}
        onRetry={onRetry}
        onDropFiles={onDropFiles}
      />,
    );

    const tree = screen.getByRole("tree", { name: "Folder contents" });
    const notesRow = screen.getByRole("treeitem", { name: "notes.md, unsaved changes" });
    const docsRow = screen.getByRole("treeitem", { name: "docs" });
    const failedRow = screen.getByRole("treeitem", {
      name: "Could not read this folder. Select to retry.",
    });

    // Slot transform and caller paddingLeft must both be present on the row.
    expect(notesRow.style.transform).toContain("translateY(");
    expect(notesRow.style.paddingLeft).toContain("var(--folder-indent)");
    expect(notesRow.getAttribute("aria-selected")).toBe("true");

    // Clicking directory toggles, clicking file selects, clicking failed placeholder retries.
    await user.click(docsRow);
    expect(onToggle).toHaveBeenCalledWith("docs", false);
    await user.click(screen.getByRole("treeitem", { name: "readme.md" }));
    expect(onSelect).toHaveBeenCalledWith("readme.md");
    await user.click(failedRow);
    expect(onRetry).toHaveBeenCalledWith("broken");

    // Context menu invokes Electron native folder file menu.
    fireEvent.contextMenu(docsRow);
    expect(scope.showFolderFileMenu).toHaveBeenCalledWith({
      tabId: "tab-1",
      path: "docs",
      directory: true,
    });

    // OS file drag-over highlights folder row via live dropTarget, then clears on drop.
    const file = new File(["abc"], "dropped.txt", { type: "text/plain" });
    const dataTransfer = {
      types: ["Files"],
      files: [file],
      dropEffect: "none",
    };
    fireEvent.dragOver(docsRow, { dataTransfer });
    expect(docsRow.hasAttribute("data-drop-target")).toBe(true);
    expect(tree.hasAttribute("data-drop-root")).toBe(false);

    fireEvent.dragOver(tree, { dataTransfer });
    expect(docsRow.hasAttribute("data-drop-target")).toBe(false);
    expect(tree.hasAttribute("data-drop-root")).toBe(true);

    fireEvent.drop(docsRow, { dataTransfer });
    expect(docsRow.hasAttribute("data-drop-target")).toBe(false);
    expect(tree.hasAttribute("data-drop-root")).toBe(false);
    expect(onDropFiles).toHaveBeenCalledWith("docs", [file]);
  });

  test("FolderTransfers uses Progress for determinate transfers and Working for indeterminate transfers", async () => {
    const { scope, emitTransfer } = installScopeMock();
    const user = userEvent.setup();
    const onDismiss = vi.fn();

    render(<FolderTransfers tabId="tab-1" notice="Drop notice" onDismissNotice={onDismiss} />);

    act(() => {
      emitTransfer({
        id: "t-det",
        tabId: "tab-1",
        kind: "drop",
        name: "archive.zip",
        done: 512,
        total: 1024,
        state: "running",
      });
      emitTransfer({
        id: "t-indet",
        tabId: "tab-1",
        kind: "save",
        name: "stream.txt",
        done: 128,
        total: 0,
        state: "running",
      });
    });

    const bar = screen.getByRole("progressbar", { name: "Copying archive.zip" });
    expect(bar.getAttribute("aria-valuenow")).toBe("512");
    expect(bar.getAttribute("aria-valuemax")).toBe("1024");

    const working = screen.getByRole("img", { name: "Saving stream.txt" });
    expect(working.classList.contains("fm-gears")).toBe(true);

    await user.click(screen.getAllByRole("button", { name: "Cancel" })[0]!);
    expect(scope.cancelFolderTransfer).toHaveBeenCalledWith("t-det");

    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalled();
  });

  test("ClashQuestion uses Workshop Bench Checkbox for Apply to all and submits choice", async () => {
    const user = userEvent.setup();
    const answer = vi.fn();

    render(
      <ClashQuestion
        question={{
          path: "docs/notes.md",
          remaining: 2,
          again: false,
          answer,
        }}
      />,
    );

    const checkbox = screen.getByRole("checkbox", {
      name: "Apply to all 3 files with existing names",
    });
    expect(checkbox.getAttribute("aria-checked")).toBe("false");
    checkbox.focus();
    await user.keyboard(" ");
    expect(checkbox.getAttribute("aria-checked")).toBe("true");

    await user.click(screen.getByRole("button", { name: "Replace" }));
    expect(answer).toHaveBeenCalledWith("replace", true);
  });

  test("FolderSearch uses shared Input and Button controls", async () => {
    installScopeMock();
    const user = userEvent.setup();
    const onOpen = vi.fn();

    render(<FolderSearch tabId="tab-1" showIgnored={false} selected={undefined} onOpen={onOpen} />);

    const input = screen.getByRole("searchbox", { name: "Search file contents" });
    await user.type(input, "workshop");

    const resultBtn = await screen.findByRole("button", { name: /docs\/notes\.md:3/i });
    await user.click(resultBtn);
    expect(onOpen).toHaveBeenCalledWith("docs/notes.md", 3);
  });

  test("FolderView wires SegmentedControl, Checkbox, Input, and FolderTree cleanly with full agent coverage", async () => {
    installScopeMock();

    function ControlledFolderView() {
      const [tab, setTab] = useState<Tab>(() => makeTab());
      const context: TabContext = {
        updateState: (state: Tab["state"]) => setTab((cur) => ({ ...cur, state })),
        close: () => {},
        onBeforeClose: () => () => {},
      } as unknown as TabContext;
      return <FolderView tab={tab} context={context} active />;
    }

    render(<ControlledFolderView />);

    await waitFor(() => {
      expect(screen.getByRole("tree", { name: "Folder contents" })).toBeTruthy();
      expect(screen.getByRole("treeitem", { name: "docs" })).toBeTruthy();
    });
    await act(async () => {
      await settle();
    });

    const components = agent
      .snapshot()
      .filter(
        (entry) => !entry.offPage && entry.component !== "more" && entry.component !== "closed",
      );
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }

    const labels = components.map((entry) => entry.label);
    for (const expected of [
      "Show ignored files",
      "Copy path",
      "Find in folder",
      "Filter by file name",
      "Folder contents",
    ]) {
      expect(labels, `${expected} missing from agent snapshot`).toContain(expected);
    }

    // Agent acts on Checkbox, Input, VirtualTree, and SegmentedControl.
    const acted = await agent.act({
      steps: [
        { ref: "Show ignored files", action: "setChecked", args: [true] },
        { ref: "Folder contents", action: "expand", args: ["docs"] },
      ],
    });
    expect(acted.ok, acted.error?.message).toBe(true);
    expect(
      screen.getByRole("checkbox", { name: "Show ignored files" }).getAttribute("aria-checked"),
    ).toBe("true");

    await waitFor(() => {
      expect(screen.getByRole("treeitem", { name: "notes.md" })).toBeTruthy();
    });

    const switched = await agent.act({
      steps: [
        { ref: "Folder contents", action: "select", args: ["docs/notes.md"] },
        { ref: "Find in folder", action: "setValue", args: ["Search"] },
      ],
    });
    expect(switched.ok, switched.error?.message).toBe(true);
    expect(screen.getByRole("radio", { name: "Search" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("searchbox", { name: "Search file contents" })).toBeTruthy();

    const backToFiles = await agent.act({
      steps: [
        { ref: "Find in folder", action: "setValue", args: ["Files"] },
        { ref: "Filter by file name", action: "setValue", args: ["notes"] },
      ],
    });
    expect(backToFiles.ok, backToFiles.error?.message).toBe(true);
    expect(
      screen.getByRole<HTMLInputElement>("searchbox", { name: "Filter by file name" }).value,
    ).toBe("notes");
  });
});
