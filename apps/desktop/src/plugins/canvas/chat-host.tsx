import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  createResizableController,
  Resizable,
  ResizableHandle,
  ResizablePanel,
} from "../../renderer/components/ui/resizable.tsx";
import {
  CHAT_PANEL_DEFAULT_WIDTH,
  CHAT_PANEL_MAX_WIDTH,
  CHAT_PANEL_MIN_WIDTH,
  type ChatTarget,
} from "../../card-chat/contract.ts";
import { useChatPanel } from "../../card-chat/panel-state.ts";
import {
  clampChatWidth,
  isPlainHomeKey,
  measureChatWidth,
  MIN_EDITOR_WIDTH,
} from "../../card-chat/resizable.ts";
import { ChatSlot } from "../../card-chat/slot.tsx";
import { ChatLatch } from "./canvas-dock.tsx";

/**
 * Shared resizable chat host for a canvas tab. Stays mounted across Board and CardEditor
 * switches so a board-paired agent's native chat view never unmounts or drops focus when
 * moving between the board and unpaired cards.
 */
export function CanvasChatHost({
  target,
  headerOffset = false,
  children,
}: {
  target: ChatTarget | null;
  headerOffset?: boolean;
  children: ReactNode;
}) {
  const { panel: chatPanel, save: saveChatPanel } = useChatPanel();
  const [resizable] = useState(createResizableController);
  const hostRef = useRef<HTMLDivElement>(null);
  const chatEnabled = target !== null;
  const chatOpen = chatEnabled && !chatPanel.hidden;
  const chatStateRef = useRef({ open: chatOpen, panel: chatPanel });
  chatStateRef.current = { open: chatOpen, panel: chatPanel };

  useEffect(() => {
    if (!chatOpen) return;
    resizable.resize("chat", `${chatPanel.width}px`);
  }, [chatOpen, chatPanel.width, resizable]);

  return (
    <Resizable
      ref={hostRef}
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
        const width = measureChatWidth(hostRef.current, layout, current.panel.width);
        if (width !== null && width !== current.panel.width) {
          saveChatPanel({ ...current.panel, width });
        }
      }}
    >
      <ResizablePanel
        id="card"
        minSize={`${MIN_EDITOR_WIDTH}px`}
        className="canvas-card-area"
        data-header-offset={headerOffset ? "true" : undefined}
      >
        {children}
        {chatEnabled && (
          <ChatLatch
            open={chatOpen}
            onOpenChange={(nextOpen) => saveChatPanel({ ...chatPanel, hidden: !nextOpen })}
          />
        )}
      </ResizablePanel>
      {chatOpen && target && (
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
                hostRef.current?.getBoundingClientRect().width || 1200,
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
            <ChatSlot tabId={target.tabId} cardId={target.cardId} width={chatPanel.width} />
          </ResizablePanel>
        </>
      )}
    </Resizable>
  );
}
