import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, test, vi } from "vite-plus/test";
import type {
  CanvasCamera,
  CanvasOp,
  CardContent,
} from "../../apps/desktop/src/canvas-records/contract.ts";
import type { NotebookViewState } from "../../apps/desktop/src/plugins/canvas/contract.ts";
import { NotebookEditor } from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor.tsx";
import { NOTEBOOK_PAGE_DRAG_MIME } from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/surface.tsx";
import { pageBlockRecords } from "../notebook-fixture.ts";

function applyOps(prev: CardContent, ops: CanvasOp[]): CardContent {
  const next: CardContent = { ...prev };
  for (const op of ops) {
    if (op.op === "del") delete next[op.id];
    else if (op.op === "put") next[op.id] = op.value;
    else if (op.op === "set") {
      const current = next[op.id];
      if (!current) continue;
      const merged: Record<string, unknown> = { ...current };
      for (const [k, v] of Object.entries(op.fields)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      next[op.id] = merged;
    }
  }
  return next;
}

function sampleContent(): CardContent {
  return {
    root0001: {
      type: "page",
      order: "V",
      title: "Voyager Mission",
    },
    ...pageBlockRecords("root0001", "# Overview\n\nTwin spacecraft launched in 1977.", "broo"),
    jup00001: {
      type: "page",
      parentId: "root0001",
      order: "V",
      title: "Jupiter Flyby",
    },
    ...pageBlockRecords("jup00001", "Discovered active volcanism on Io.", "bjup"),
    saturn01: {
      type: "page",
      parentId: "root0001",
      order: "k",
      title: "Saturn Flyby",
    },
    ...pageBlockRecords("saturn01", "Studied rings and Titan haze.", "bsat"),
  };
}

function NotebookHarness({
  initialContent = sampleContent(),
  initialCamera = { x: 0, y: 0, zoom: 0.6 },
  cameraOverride,
  initialState = {},
  onBack = vi.fn(),
  onDockVisible = vi.fn(),
  onOpenToolbar = vi.fn(),
}: {
  initialContent?: CardContent;
  initialCamera?: CanvasCamera;
  cameraOverride?: CanvasCamera;
  initialState?: NotebookViewState;
  onBack?: () => void;
  onDockVisible?: (visible: boolean) => void;
  onOpenToolbar?: () => void;
}) {
  const [content, setContent] = useState<CardContent>(initialContent);
  const [camera, setCamera] = useState<CanvasCamera>(initialCamera);
  const effectiveCamera = cameraOverride ?? camera;
  const [viewState, setViewState] = useState<NotebookViewState>(initialState);
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
  const [viewTools, setViewTools] = useState<HTMLDivElement | null>(null);
  const [seq] = useState(() => ({ value: 0 }));

  return (
    <div style={{ width: 1200, height: 800 }}>
      <div ref={setTools} data-testid="dock-tools" />
      <div ref={setViewTools} data-testid="dock-view-tools" />
      <NotebookEditor
        tabId="00000000-0000-4000-8000-000000000001"
        cardId="card0001"
        cardTitle="Field Notes"
        content={content}
        history={{ canUndo: true, canRedo: false, undoLabel: "Edit page" }}
        editable={true}
        active={true}
        camera={effectiveCamera}
        onCamera={setCamera}
        onBack={onBack}
        write={(_label, ops) => setContent((prev) => applyOps(prev, ops))}
        step={vi.fn()}
        newId={() => `new0000${++seq.value}`}
        onFlush={() => () => {}}
        tools={tools}
        viewTools={viewTools}
        onOpenToolbar={onOpenToolbar}
        onDockVisible={onDockVisible}
        notebookState={viewState}
        onNotebookState={setViewState}
      />
    </div>
  );
}

describe("NotebookEditor UI surface", () => {
  test("empty notebook offers Create first page and opens it directly for editing", () => {
    const onDockVisible = vi.fn();
    render(<NotebookHarness initialContent={{}} onDockVisible={onDockVisible} />);

    const createBtn = screen.getByRole("button", { name: /create first page/i });
    fireEvent.click(createBtn);

    // Opened directly into always-editable Page view (hiding the bottom-right dock).
    expect(screen.getByLabelText("Page title")).toBeTruthy();
    expect(onDockVisible).toHaveBeenLastCalledWith(false);
    // No Read/Edit toggle exists.
    expect(screen.queryByRole("button", { name: /^edit$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^done$/i })).toBeNull();
  });

  test("switches across bird, skim, and read semantic zoom tiers and runs spatial search", () => {
    const { rerender } = render(<NotebookHarness cameraOverride={{ x: 0, y: 0, zoom: 0.25 }} />);
    const rootNode = document.querySelector('[data-page-id="root0001"]')!;
    expect(rootNode.getAttribute("data-tier")).toBe("bird");

    // Skim tier: single Open button, no Images filter toggle.
    rerender(<NotebookHarness cameraOverride={{ x: 0, y: 0, zoom: 0.6 }} />);
    expect(document.querySelector('[data-page-id="root0001"]')?.getAttribute("data-tier")).toBe(
      "skim",
    );
    expect(screen.queryByRole("button", { name: /images/i })).toBeNull();
    expect(within(rootNode as HTMLElement).getAllByRole("button", { name: "Open" })).toHaveLength(
      1,
    );

    // Search dims non-matching pages and highlights the match with a snippet.
    const searchInput = screen.getByLabelText("Search notebook pages");
    fireEvent.change(searchInput, { target: { value: "volcanism" } });
    expect(document.querySelector('[data-page-id="jup00001"]')?.getAttribute("data-match")).toBe(
      "true",
    );
    expect(document.querySelector('[data-page-id="saturn01"]')?.getAttribute("data-dimmed")).toBe(
      "true",
    );
    expect(screen.getByText("1/1")).toBeTruthy();

    // Read tier renders full formatted body inside scrollable card.
    rerender(<NotebookHarness cameraOverride={{ x: 0, y: 0, zoom: 0.95 }} />);
    expect(document.querySelector('[data-page-id="root0001"]')?.getAttribute("data-tier")).toBe(
      "read",
    );
    expect(document.querySelector(".nb-node-read-body")).not.toBeNull();
  });

  test("opens always-editable page with 40px header, sidebar toggle, drag-to-link, and layered Escape", () => {
    const onBack = vi.fn();
    const onDockVisible = vi.fn();
    render(<NotebookHarness onBack={onBack} onDockVisible={onDockVisible} />);

    // Open root page via its single Open button.
    const rootNode = document.querySelector('[data-page-id="root0001"]') as HTMLElement;
    fireEvent.click(within(rootNode).getByRole("button", { name: "Open" }));
    expect(onDockVisible).toHaveBeenLastCalledWith(false);

    // Header has Tree, Hide pages (PanelLeftClose), formatting controls, and Esc · Tree hint.
    expect(screen.getByRole("button", { name: /tree/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide pages" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Bold" })).toBeTruthy();
    // Code is a block of its own; there is no code formatting inside a line.
    expect(screen.getByRole("button", { name: "Code block" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Inline code" })).toBeNull();
    expect(screen.getByText("Esc · Tree")).toBeTruthy();

    // Ctrl+\ hides and shows the putty Pages sidebar.
    expect(screen.getByLabelText("Pages")).toBeTruthy();
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(screen.queryByLabelText("Pages")).toBeNull();
    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(screen.getByLabelText("Pages")).toBeTruthy();

    // Drag a page from the sidebar onto the document surface to drop a live page-link chip.
    const surface = document.querySelector(".nb-editor-surface") as HTMLElement;
    const dataTransfer = {
      types: [NOTEBOOK_PAGE_DRAG_MIME],
      dropEffect: "link",
      getData: (type: string) => (type === NOTEBOOK_PAGE_DRAG_MIME ? "saturn01" : ""),
    };
    fireEvent.dragOver(surface, { dataTransfer, clientX: 100, clientY: 100 });
    fireEvent.drop(surface, { dataTransfer, clientX: 100, clientY: 100 });

    const chip = document.querySelector('[data-page-link="saturn01"]') as HTMLElement;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toBe("Saturn Flyby");

    // Clicking the chip navigates straight to Saturn Flyby.
    fireEvent.click(chip);
    expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe("Saturn Flyby");

    // Renaming Saturn Flyby updates the chip label when we return to Voyager Mission.
    fireEvent.change(screen.getByLabelText("Page title"), {
      target: { value: "Saturn & Rings" },
    });
    fireEvent.blur(screen.getByLabelText("Page title"));
    fireEvent.click(screen.getByRole("button", { name: "Voyager Mission" }));
    expect(document.querySelector('[data-page-link="saturn01"]')?.textContent).toBe(
      "Saturn & Rings",
    );

    // Layered Escape: 1) Open Page -> Tree
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(screen.queryByLabelText("Page title")).toBeNull();
    expect(onDockVisible).toHaveBeenLastCalledWith(true);
    expect(onBack).not.toHaveBeenCalled();

    // 2) Active search -> clears search without leaving Tree
    const searchInput = screen.getByLabelText("Search notebook pages");
    fireEvent.change(searchInput, { target: { value: "Saturn" } });
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect((screen.getByLabelText("Search notebook pages") as HTMLInputElement).value).toBe("");
    expect(onBack).not.toHaveBeenCalled();

    // 3) Tree with no search -> returns to Board
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
