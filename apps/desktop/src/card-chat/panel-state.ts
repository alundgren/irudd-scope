import { useSyncExternalStore } from "react";
import { defaultChatPanel, type ChatPanelState } from "./contract.ts";

// One panel width and visibility for every card and app chat, read from main once per window.
let panel: ChatPanelState = defaultChatPanel();
let started = false;
let dirty = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function subscribe(listener: () => void) {
  if (!started) {
    started = true;
    window.scope.onCanvasChatPanel((next) => {
      panel = next;
      dirty = true;
      notify();
    });
    void window.scope.canvasChatPanel().then(
      (saved) => {
        if (saved && !dirty) {
          panel = saved;
          notify();
        }
      },
      () => {},
    );
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function save(next: ChatPanelState) {
  panel = next;
  dirty = true;
  notify();
  void window.scope.saveCanvasChatPanel(next).catch(() => {});
}

/** Saved width and visibility of the card/app editor's chat sidebar. */
export function useChatPanel() {
  const current = useSyncExternalStore(subscribe, () => panel);
  return { panel: current, save };
}
