import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "../../renderer/components/ui/button.tsx";
import {
  createResizableController,
  Resizable,
  ResizableHandle,
  ResizablePanel,
} from "../../renderer/components/ui/resizable.tsx";
import { SettingsContext } from "../../renderer/settings-context.tsx";
import { HistoryButtons } from "./board-toolbar.tsx";
import { CanvasDock, ChatLatch } from "./canvas-dock.tsx";
import {
  CHAT_PANEL_DEFAULT_WIDTH,
  CHAT_PANEL_MAX_WIDTH,
  CHAT_PANEL_MIN_WIDTH,
} from "./chat/contract.ts";
import { useChatPanel } from "./chat/panel-state.ts";
import { ChatSlot } from "./chat/slot.tsx";
import { findCardType } from "./cards/registry.ts";
import { findCardView } from "./cards/views.ts";
import type {
  BoardCard,
  CanvasCamera,
  CanvasCardRow,
  CanvasHistoryState,
  CanvasOp,
  NotebookViewState,
} from "./contract.ts";
import { useToolbarState } from "./toolbar-state.ts";
import type { CanvasWrite } from "./use-canvas.ts";

/** Hands out IDs main reserved for the canvas, and asks for more before they run out. */
export function useIdPool(tabId: string) {
  const pool = useRef<string[]>([]);
  const loading = useRef(false);
  const fallback = useRef(0);
  const refill = useCallback(() => {
    if (loading.current || pool.current.length >= 16) return;
    loading.current = true;
    void window.scope
      .canvasIds({ tabId, count: 32 })
      .then((ids) => pool.current.push(...ids))
      .catch(() => {})
      .finally(() => {
        loading.current = false;
      });
  }, [tabId]);
  useEffect(refill, [refill]);
  return useCallback(() => {
    const id = pool.current.shift();
    refill();
    // Without a reserved ID the record waits for main to name it, so it shows a moment later.
    return id ?? `$new${++fallback.current}`;
  }, [refill]);
}

const MIN_EDITOR_WIDTH = 280;

function clampChatWidth(width: number, containerWidth: number): number {
  const max = Math.min(
    CHAT_PANEL_MAX_WIDTH,
    Math.max(CHAT_PANEL_MIN_WIDTH, Math.floor(containerWidth - MIN_EDITOR_WIDTH)),
  );
  return Math.min(max, Math.max(CHAT_PANEL_MIN_WIDTH, Math.round(width)));
}

function measureChatWidth(
  editor: HTMLDivElement | null,
  layout: readonly number[],
  fallbackWidth: number,
): number | null {
  const slotEl = editor?.querySelector<HTMLElement>(".canvas-chat-slot");
  if (!slotEl) return null;
  const containerWidth = editor?.getBoundingClientRect().width || 1200;
  const slotWidth = slotEl.getBoundingClientRect().width;
  const measured =
    slotWidth > 0
      ? slotWidth
      : layout[1] !== undefined
        ? (layout[1] / 100) * containerWidth
        : fallbackWidth;
  return clampChatWidth(measured, containerWidth);
}

function isPlainHomeKey(event: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}) {
  return (
    event.key === "Home" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
  );
}

/**
 * A card's editor filling the tab, with a top-right brass latch for Card Chat and a
 * bottom-right telescoping toolbar holding Board, card tools, and view controls.
 */
export function CardEditor({
  tabId,
  cardId,
  card,
  row,
  highlighted,
  history,
  editable,
  active,
  camera,
  onCamera,
  onBack,
  write,
  step,
  newId,
  onFlush,
  onEscape,
  notebookState,
  onNotebookState,
}: {
  tabId: string;
  cardId: string;
  card: BoardCard;
  row: CanvasCardRow;
  highlighted: readonly string[] | undefined;
  history: CanvasHistoryState | undefined;
  editable: boolean;
  active: boolean;
  camera: CanvasCamera;
  onCamera: (camera: CanvasCamera) => void;
  onBack: () => void;
  write: CanvasWrite;
  step: (direction: "undo" | "redo") => void;
  newId: () => string;
  onFlush: (flush: () => void) => () => void;
  onEscape?: (handler: () => boolean) => () => void;
  notebookState?: NotebookViewState;
  onNotebookState?: (next: NotebookViewState) => void;
}) {
  // An older Scope keeps a newer card's content byte for byte and never edits it.
  const chatEnabled = Boolean(
    useContext(SettingsContext)?.settings?.cardChatEnabled && editable && active,
  );
  const { panel: chatPanel, save: saveChatPanel } = useChatPanel();
  const [resizable] = useState(createResizableController);
  const editorRef = useRef<HTMLDivElement>(null);
  const chatOpen = chatEnabled && !chatPanel.hidden;
  const chatStateRef = useRef({ open: chatOpen, panel: chatPanel });
  chatStateRef.current = { open: chatOpen, panel: chatPanel };
  const known = row.typeVersion <= (findCardType(row.type)?.version ?? 0);
  const view = known ? findCardView(row.type) : undefined;
  const target = { card: cardId };
  const save = useCallback(
    (label: string, ops: CanvasOp[]) => void write({ card: cardId }, label, ops),
    [write, cardId],
  );
  const {
    toolbar,
    loaded: toolbarLoaded,
    save: saveToolbar,
    open: openToolbar,
  } = useToolbarState();
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
  const [viewTools, setViewTools] = useState<HTMLDivElement | null>(null);
  const [dockVisible, setDockVisible] = useState(true);

  useEffect(() => {
    setDockVisible(true);
  }, [cardId]);

  useEffect(() => {
    if (!chatOpen) return;
    resizable.resize("chat", `${chatPanel.width}px`);
  }, [chatOpen, chatPanel.width, resizable]);

  return (
    <Resizable
      ref={editorRef}
      controller={resizable}
      orientation="horizontal"
      step={2}
      largeStep={6}
      className="canvas-card-editor"
      render={(props, state) => (
        <div {...props} data-resizing={chatOpen && state.dragging ? "true" : undefined} />
      )}
      onLayoutCommit={(layout, details) => {
        const current = chatStateRef.current;
        if (!current.open || details.reason === "resize" || details.reason === "imperative") return;
        const width = measureChatWidth(editorRef.current, layout, current.panel.width);
        if (width !== null && width !== current.panel.width) {
          saveChatPanel({ ...current.panel, width });
        }
      }}
    >
      <ResizablePanel
        id="card"
        minSize={`${MIN_EDITOR_WIDTH}px`}
        className="canvas-card-area"
        data-header-offset={!dockVisible ? "true" : undefined}
      >
        {view ? (
          <view.Editor
            key={cardId}
            tabId={tabId}
            cardId={target.card}
            cardTitle={card.title}
            content={row.content}
            history={history}
            highlighted={highlighted}
            editable={editable}
            active={active}
            camera={camera}
            onCamera={onCamera}
            onBack={onBack}
            write={save}
            step={step}
            newId={newId}
            onFlush={onFlush}
            onEscape={onEscape}
            tools={tools}
            viewTools={viewTools}
            onOpenToolbar={openToolbar}
            onDockVisible={setDockVisible}
            notebookState={notebookState}
            onNotebookState={onNotebookState}
          />
        ) : (
          <p className="content-notice" role="status">
            This card needs a newer Scope. Its content is kept as it is.
          </p>
        )}
        {chatEnabled && (
          <ChatLatch
            open={chatOpen}
            onOpenChange={(nextOpen) => saveChatPanel({ ...chatPanel, hidden: !nextOpen })}
          />
        )}
        {dockVisible && (
          <CanvasDock
            label="Card"
            stowed={toolbar.stowed}
            ready={toolbarLoaded}
            onStowedChange={(stowed) => saveToolbar({ stowed })}
          >
            <Button
              size="xs"
              variant="ghost"
              title={view?.keepsEscape ? "Back to board" : "Back to board · Escape"}
              onClick={onBack}
            >
              <ArrowLeft /> Board
            </Button>
            {view?.directEdits !== false && (
              <>
                <h2 className="canvas-card-heading" title={card.title}>
                  {card.title}
                </h2>
                {editable && <HistoryButtons history={history} onStep={step} />}
              </>
            )}
            <div ref={setTools} className="canvas-card-type-tools" />
            <div ref={setViewTools} className="canvas-card-type-tools" />
          </CanvasDock>
        )}
      </ResizablePanel>
      {chatOpen && (
        <>
          <ResizableHandle
            className="canvas-chat-resizer"
            aria-label="Resize chat panel"
            onKeyDownCapture={(event) => {
              if (!isPlainHomeKey(event)) return;
              event.preventDefault();
              event.stopPropagation();
              const width = clampChatWidth(
                CHAT_PANEL_DEFAULT_WIDTH,
                editorRef.current?.getBoundingClientRect().width || 1200,
              );
              resizable.resize("chat", `${width}px`);
              saveChatPanel({ ...chatPanel, width });
            }}
          />
          <ResizablePanel
            id="chat"
            className="canvas-chat-panel"
            defaultSize={`${chatPanel.width}px`}
            minSize={`${CHAT_PANEL_MIN_WIDTH}px`}
            maxSize={`${CHAT_PANEL_MAX_WIDTH}px`}
          >
            <ChatSlot tabId={tabId} cardId={cardId} width={chatPanel.width} />
          </ResizablePanel>
        </>
      )}
    </Resizable>
  );
}
