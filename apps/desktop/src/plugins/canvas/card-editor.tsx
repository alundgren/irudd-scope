import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { Button } from "../../renderer/components/ui/button.tsx";
import { SettingsContext } from "../../renderer/settings-context.tsx";
import type {
  BoardCard,
  CanvasCamera,
  CanvasCardRow,
  CanvasHistoryState,
  CanvasOp,
} from "../../canvas-records/contract.ts";
import type { CanvasWrite } from "../../canvas-records/use-records.ts";
import { resolveCanvasChatTarget, usePairedTargets } from "../../card-chat/panel-state.ts";
import { HistoryButtons } from "./board-toolbar.tsx";
import { CanvasDock } from "./canvas-dock.tsx";
import { CanvasChatHost } from "./chat-host.tsx";
import { findCardType } from "./cards/registry.ts";
import { findCardView } from "./cards/views.ts";
import type { NotebookViewState } from "./contract.ts";
import { useToolbarState } from "./toolbar-state.ts";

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

/**
 * A card's editor filling the tab, with a bottom-right telescoping toolbar holding Board,
 * card tools, and view controls. When rendered inside `CanvasView`, `CanvasChatHost` sits
 * above the board/card switch; when rendered standalone, this wraps itself in `CanvasChatHost`.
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
  promoting = false,
  onPromote,
  hosted = false,
  onDockVisible,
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
  promoting?: boolean;
  onPromote?: () => void;
  hosted?: boolean;
  onDockVisible?: (visible: boolean) => void;
}) {
  const pairedTargets = usePairedTargets();
  const localEnabled = Boolean(useContext(SettingsContext)?.settings?.cardChatEnabled);
  const standaloneTarget = hosted
    ? null
    : resolveCanvasChatTarget({
        tabId,
        openCardId: cardId,
        pairedTargets,
        localEnabled,
        editable,
        active,
      });
  // An older Scope keeps a newer card's content byte for byte and never edits it.
  const known = row.typeVersion <= (findCardType(row.type)?.version ?? 0);
  const view = known ? findCardView(row.type) : undefined;
  const target = { card: cardId };
  const save = useCallback(
    (label: string, ops: CanvasOp[]) => write({ card: cardId }, label, ops),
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

  const handleDockVisible = useCallback(
    (visible: boolean) => {
      setDockVisible(visible);
      onDockVisible?.(visible);
    },
    [onDockVisible],
  );

  useEffect(() => {
    setDockVisible(true);
    onDockVisible?.(true);
  }, [cardId, onDockVisible]);

  const content = (
    <>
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
          onDockVisible={handleDockVisible}
          notebookState={notebookState}
          onNotebookState={onNotebookState}
        />
      ) : (
        <p className="content-notice" role="status">
          This card needs a newer Scope. Its content is kept as it is.
        </p>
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
          {editable && onPromote && (
            <Button
              size="xs"
              variant="ghost"
              title="Promote to standalone app tab"
              disabled={promoting}
              onClick={onPromote}
            >
              <ArrowUpRight /> Promote to App
            </Button>
          )}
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
    </>
  );

  if (hosted) return content;
  return (
    <CanvasChatHost target={standaloneTarget} headerOffset={!dockVisible}>
      {content}
    </CanvasChatHost>
  );
}
