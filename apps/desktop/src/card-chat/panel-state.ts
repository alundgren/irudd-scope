import { useSyncExternalStore } from "react";
import { BOARD_CARD_ID } from "../canvas-records/contract.ts";
import { defaultChatPanel, type ChatPanelState, type ChatTarget } from "./contract.ts";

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

let pairedTargets: ChatTarget[] = [];
let pairedStarted = false;
const pairedListeners = new Set<() => void>();
const notifyPaired = () => pairedListeners.forEach((listener) => listener());

function subscribePaired(listener: () => void) {
  if (!pairedStarted) {
    pairedStarted = true;
    window.scope.onPairedChatsChanged?.((next) => {
      pairedTargets = next;
      notifyPaired();
    });
    void window.scope.pairedChats?.().then(
      (initial) => {
        pairedTargets = initial;
        notifyPaired();
      },
      () => {},
    );
  }
  pairedListeners.add(listener);
  return () => {
    pairedListeners.delete(listener);
  };
}

/** All currently paired T3 Code chat targets in this window. */
export function usePairedTargets(): readonly ChatTarget[] {
  return useSyncExternalStore(subscribePaired, () => pairedTargets);
}

/** Whether an external T3 Code agent is currently paired with `(tabId, cardId)`. */
export function useChatPaired(tabId: string, cardId: string): boolean {
  const targets = usePairedTargets();
  return targets.some((entry) => entry.tabId === tabId && entry.cardId === cardId);
}

/**
 * Resolves which chat target (if any) a canvas tab should display.
 * When a card is open: card's own pairing > canvas board pairing > local Card chat.
 * On the board view: paired board agent only.
 */
export function resolveCanvasChatTarget({
  tabId,
  openCardId,
  pairedTargets: paired,
  localEnabled,
  editable,
  active,
}: {
  tabId: string;
  openCardId: string | undefined;
  pairedTargets: readonly ChatTarget[];
  localEnabled: boolean;
  editable: boolean;
  active: boolean;
}): ChatTarget | null {
  if (!editable || !active) return null;
  if (openCardId) {
    if (paired.some((entry) => entry.tabId === tabId && entry.cardId === openCardId)) {
      return { tabId, cardId: openCardId };
    }
    if (paired.some((entry) => entry.tabId === tabId && entry.cardId === BOARD_CARD_ID)) {
      return { tabId, cardId: BOARD_CARD_ID };
    }
    if (localEnabled) {
      return { tabId, cardId: openCardId };
    }
    return null;
  }
  if (paired.some((entry) => entry.tabId === tabId && entry.cardId === BOARD_CARD_ID)) {
    return { tabId, cardId: BOARD_CARD_ID };
  }
  return null;
}
