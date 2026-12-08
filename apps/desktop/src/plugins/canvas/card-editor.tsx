import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { ArrowLeft, GripVertical, PanelRightClose, PanelRightOpen } from "lucide-react";
import { Button } from "../../renderer/components/ui/button.tsx";
import { FloatingOverlay } from "../../renderer/components/ui/floating-overlay.tsx";
import { SettingsContext } from "../../renderer/settings-context.tsx";
import { HistoryButtons } from "./board-toolbar.tsx";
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
} from "./contract.ts";
import { useToolbarPosition } from "./toolbar-position.ts";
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

function ChatResizer({
  editorRef,
  width,
  dragWidth,
  onDrag,
  onCommit,
}: {
  editorRef: RefObject<HTMLDivElement | null>;
  width: number;
  dragWidth: number | null;
  onDrag: (width: number | null) => void;
  onCommit: (width: number) => void;
}) {
  const clamp = (next: number) =>
    clampChatWidth(next, editorRef.current?.getBoundingClientRect().width ?? 1200);
  const onKeyDown = (event: KeyboardEvent) => {
    const delta = event.shiftKey ? 48 : 16;
    const next =
      event.key === "ArrowLeft"
        ? width + delta
        : event.key === "ArrowRight"
          ? width - delta
          : event.key === "Home"
            ? CHAT_PANEL_DEFAULT_WIDTH
            : null;
    if (next === null) return;
    event.preventDefault();
    onCommit(clamp(next));
  };
  return (
    <div
      className="canvas-chat-resizer"
      role="separator"
      aria-label="Resize chat panel"
      aria-orientation="vertical"
      aria-valuemin={CHAT_PANEL_MIN_WIDTH}
      aria-valuemax={CHAT_PANEL_MAX_WIDTH}
      aria-valuenow={dragWidth ?? width}
      tabIndex={0}
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.focus();
        onDrag(width);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId) || !editorRef.current) return;
        const rect = editorRef.current.getBoundingClientRect();
        onDrag(clampChatWidth(rect.right - event.clientX, rect.width));
      }}
      onPointerUp={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        event.currentTarget.releasePointerCapture(event.pointerId);
        if (dragWidth !== null) {
          onCommit(dragWidth);
          onDrag(null);
        }
      }}
      onPointerCancel={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
        onDrag(null);
      }}
      onKeyDown={onKeyDown}
    />
  );
}

/**
 * A card's editor filling the tab. A small toolbar floating over it holds the way back to the
 * board, the title, the card's own undo, and the card type's tools.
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
}) {
  // An older Scope keeps a newer card's content byte for byte and never edits it.
  const chatEnabled = Boolean(
    useContext(SettingsContext)?.settings?.cardChatEnabled && editable && active,
  );
  const { panel: chatPanel, save: saveChatPanel } = useChatPanel();
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const chatOpen = chatEnabled && !chatPanel.hidden;
  const chatWidth = dragWidth ?? chatPanel.width;
  const known = row.typeVersion <= (findCardType(row.type)?.version ?? 0);
  const view = known ? findCardView(row.type) : undefined;
  const target = { card: cardId };
  const save = useCallback(
    (label: string, ops: CanvasOp[]) => void write({ card: cardId }, label, ops),
    [write, cardId],
  );
  const toolbar = useToolbarPosition();
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
  return (
    <div
      ref={editorRef}
      className="canvas-card-editor"
      data-resizing={dragWidth !== null ? "true" : undefined}
    >
      <div className="canvas-card-area">
        {view ? (
          <view.Editor
            key={cardId}
            cardId={target.card}
            content={row.content}
            highlighted={highlighted}
            editable={editable}
            active={active}
            camera={camera}
            onCamera={onCamera}
            write={save}
            step={step}
            newId={newId}
            onFlush={onFlush}
            tools={tools}
          />
        ) : (
          <p className="content-notice" role="status">
            This card needs a newer Scope. Its content is kept as it is.
          </p>
        )}
        {/* Shown once the saved place is known, so it never jumps after opening. */}
        {toolbar.loaded && (
          <FloatingOverlay
            className="canvas-card-toolbar fm-light"
            label="card toolbar"
            position={toolbar.position}
            onPosition={toolbar.save}
          >
            <GripVertical className="canvas-card-grip" aria-hidden="true" />
            <div className="canvas-card-tools" role="toolbar" aria-label="Card">
              <Button
                size="sm"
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
              {chatEnabled && (
                <Button
                  size={chatOpen ? "icon-sm" : "sm"}
                  variant="ghost"
                  aria-label={chatOpen ? "Hide chat" : "Show chat"}
                  aria-pressed={chatOpen}
                  title={chatOpen ? "Hide chat" : "Show chat"}
                  onClick={() => saveChatPanel({ ...chatPanel, hidden: !chatPanel.hidden })}
                >
                  {chatOpen ? (
                    <PanelRightClose />
                  ) : (
                    <>
                      <PanelRightOpen /> Chat
                    </>
                  )}
                </Button>
              )}
            </div>
          </FloatingOverlay>
        )}
      </div>
      {chatOpen && (
        <>
          <ChatResizer
            editorRef={editorRef}
            width={chatPanel.width}
            dragWidth={dragWidth}
            onDrag={setDragWidth}
            onCommit={(width) => saveChatPanel({ ...chatPanel, width })}
          />
          <ChatSlot tabId={tabId} cardId={cardId} width={chatWidth} />
        </>
      )}
    </div>
  );
}
