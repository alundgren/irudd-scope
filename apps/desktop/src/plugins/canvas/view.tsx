import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { Schema } from "effect";
import type { TabContext } from "../api.ts";
import type { Tab } from "../../workspace/contract.ts";
import { WorkspaceNavigationContext } from "../../workspace/navigation-context.ts";
import { PROTOTYPE_CARD_TYPE } from "../../prototype/contract.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import { operationError } from "../../renderer/operation-error.ts";
import { SettingsContext } from "../../renderer/settings-context.tsx";
import { resolveCanvasChatTarget, usePairedTargets } from "../../card-chat/panel-state.ts";
import { Board, defaultCamera } from "./board.tsx";
import { CardEditor, useIdPool } from "./card-editor.tsx";
import { CanvasChatHost } from "./chat-host.tsx";
import { findCardView } from "./cards/views.ts";
import type {
  CanvasCamera,
  CanvasTarget,
  CanvasWriteResult,
} from "../../canvas-records/contract.ts";
import { useCanvas } from "../../canvas-records/use-records.ts";
import { CanvasTabState, canvasTabState } from "./contract.ts";
import "./style.css";

const EDITOR_CAMERA: CanvasCamera = { x: -80, y: -80, zoom: 1 };

function savedState(tab: Tab): CanvasTabState {
  try {
    return Schema.decodeUnknownSync(CanvasTabState)(tab.state);
  } catch {
    return canvasTabState();
  }
}

/** Tab state the view saves itself: the cameras and which card is open. */
function useViewState(tab: Tab, context: TabContext) {
  const state = useRef(savedState(tab));
  const [data, setData] = useState(state.current.data);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const incomingOpen = savedState(tab).data.open;
  useEffect(() => {
    if (incomingOpen === state.current.data.open) return;
    const { open: _previous, ...rest } = state.current.data;
    state.current = {
      ...state.current,
      data: incomingOpen ? { ...rest, open: incomingOpen } : rest,
    };
    setData(state.current.data);
  }, [incomingOpen]);
  const save = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    context.updateState(state.current);
  }, [context]);
  // Cameras are tab state, not content, so moving around never enters history.
  const update = useCallback(
    (
      change: (data: CanvasTabState["data"]) => CanvasTabState["data"],
      now = false,
      rerender = true,
    ) => {
      state.current = { ...state.current, data: change(state.current.data) };
      if (rerender) setData(state.current.data);
      if (now) return save();
      clearTimeout(timer.current);
      timer.current = setTimeout(save, 250);
    },
    [save],
  );
  const flush = useCallback(() => {
    if (timer.current) save();
  }, [save]);
  return { data, update, flush };
}

export function CanvasView({
  tab,
  context,
  active,
  viewing,
}: {
  tab: Tab;
  context: TabContext;
  active: boolean;
  viewing: boolean;
}) {
  const [notice, setNotice] = useState("");
  const [promoting, setPromoting] = useState(false);
  const [dockVisible, setDockVisible] = useState(true);
  const nav = useContext(WorkspaceNavigationContext);
  const localChatEnabled = Boolean(useContext(SettingsContext)?.settings?.cardChatEnabled);
  const pairedTargets = usePairedTargets();
  const canvas = useCanvas(context.tabId, setNotice);
  const { data, update, flush } = useViewState(tab, context);
  const newId = useIdPool(context.tabId);
  const open = data.open;
  const openCard = open && canvas.snapshot?.cards[open] && canvas.snapshot.board.cards[open];
  const openCardId = openCard && open ? open : undefined;
  const chatTarget = resolveCanvasChatTarget({
    tabId: context.tabId,
    openCardId,
    pairedTargets,
    localEnabled: localChatEnabled,
    editable: !viewing,
    active,
  });

  useEffect(() => {
    if (!openCardId) setDockVisible(true);
  }, [openCardId]);

  const close = useCallback(() => update(({ open: _open, ...rest }) => rest, true), [update]);
  const editorEscape = useRef<(() => boolean) | undefined>(undefined);
  const onEditorEscape = useCallback((handler: () => boolean) => {
    editorEscape.current = handler;
    return () => {
      if (editorEscape.current === handler) editorEscape.current = undefined;
    };
  }, []);
  const escapeCloses = !!openCard && !findCardView(openCard.type)?.keepsEscape;
  useEffect(
    () =>
      context.onEscape(() => {
        if (editorEscape.current?.()) return true;
        if (escapeCloses) {
          close();
          return true;
        }
        return false;
      }),
    [escapeCloses, close],
  );
  // Closing a card's editor stops its chat program; switching to another tab does not.
  const shown = useRef(open);
  useEffect(() => {
    const before = shown.current;
    shown.current = open;
    if (before && before !== open)
      void window.scope
        .chatLayout({
          target: { tabId: context.tabId, cardId: before },
          bounds: null,
          closed: true,
        })
        .catch(() => {});
  }, [open, context.tabId]);
  // The open editor's unwritten work, such as text being typed, written before the tab closes.
  const editorFlush = useRef<() => void>(undefined);
  const onFlush = useCallback((run: () => void) => {
    editorFlush.current = run;
    return () => {
      if (editorFlush.current === run) editorFlush.current = undefined;
    };
  }, []);
  useEffect(
    () =>
      context.onBeforeClose(async () => {
        editorFlush.current?.();
        flush();
        await canvas.flush();
      }),
    [canvas.flush, flush],
  );

  const step = useCallback(
    (target: CanvasTarget, direction: "undo" | "redo") =>
      void canvas.step(target, direction).then((result: CanvasWriteResult) => {
        if (!result.ok || !result.kept.length) return;
        const names = result.kept.map((kept) =>
          "board" in target
            ? (canvas.snapshot?.board.cards[kept.id]?.title ?? "a card")
            : "a record",
        );
        setNotice(`Kept ${[...new Set(names)].join(", ")} as it is now.`);
      }),
    [canvas.step, canvas.snapshot],
  );

  const promote = useCallback(
    async (cardId: string) => {
      if (promoting) return;
      setPromoting(true);
      try {
        await canvas.flush();
        const created = await window.scope.promotePrototypeToApp({
          sourceTabId: context.tabId,
          sourceCardId: cardId,
        });
        await nav?.openCreatedTab(created);
      } catch (error) {
        setNotice(operationError(error, "Could not promote this prototype to an app."));
      } finally {
        setPromoting(false);
      }
    },
    [promoting, canvas.flush, context.tabId, nav],
  );

  if (!canvas.snapshot)
    return (
      <div className="content-notice" role={canvas.loadError ? "alert" : "status"}>
        {canvas.loadError ? (
          <>
            <span>Could not open this canvas.</span>
            <Button size="sm" onClick={() => void canvas.reload()}>
              Retry
            </Button>
          </>
        ) : (
          "Opening canvas…"
        )}
      </div>
    );
  return (
    <div className="canvas-view">
      {notice && (
        <div className="content-notice" role="status">
          <span>{notice}</span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Dismiss canvas notice"
            onClick={() => setNotice("")}
          >
            <X />
          </Button>
        </div>
      )}
      <CanvasChatHost target={chatTarget} headerOffset={Boolean(openCardId && !dockVisible)}>
        {openCard && open ? (
          <CardEditor
            tabId={context.tabId}
            cardId={open}
            card={openCard}
            row={canvas.snapshot.cards[open]}
            highlighted={canvas.highlights[open]}
            history={canvas.snapshot.history[open]}
            editable={!viewing}
            active={active}
            camera={data.cameras?.[open] ?? EDITOR_CAMERA}
            onCamera={(camera) =>
              update((data) => ({ ...data, cameras: { ...data.cameras, [open]: camera } }))
            }
            onBack={close}
            write={canvas.write}
            step={(direction) => step({ card: open }, direction)}
            newId={newId}
            onFlush={onFlush}
            onEscape={onEditorEscape}
            notebookState={data.notebooks?.[open]}
            onNotebookState={(next) =>
              update((current) => ({
                ...current,
                notebooks: { ...current.notebooks, [open]: next },
              }))
            }
            promoting={promoting}
            onPromote={openCard.type === PROTOTYPE_CARD_TYPE ? () => void promote(open) : undefined}
            hosted
            onDockVisible={setDockVisible}
          />
        ) : (
          <Board
            tabId={context.tabId}
            name={tab.title}
            onRename={context.rename}
            snapshot={canvas.snapshot}
            camera={data.camera ?? defaultCamera}
            editable={!viewing}
            active={active}
            onCamera={(camera) => update((data) => ({ ...data, camera }), false, false)}
            onOpen={(id) => update((data) => ({ ...data, open: id }), true)}
            promoting={promoting}
            onPromote={(id) => void promote(id)}
            write={canvas.write}
            step={(direction) => step({ board: true }, direction)}
          />
        )}
      </CanvasChatHost>
    </div>
  );
}
