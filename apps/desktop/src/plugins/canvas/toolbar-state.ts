import { useSyncExternalStore } from "react";
import { defaultCanvasToolbar, type CanvasToolbarState } from "../../canvas-records/contract.ts";

type ToolbarSnapshot = CanvasToolbarState & { loaded: boolean };

// One open/stowed state for every board and card in every canvas, read from main once per window.
let snapshot: ToolbarSnapshot = { ...defaultCanvasToolbar(), loaded: false };
let started = false;
let dirty = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function subscribe(listener: () => void) {
  if (!started) {
    started = true;
    const load = window.scope?.canvasToolbar;
    if (load) {
      void load().then(
        (saved) => {
          snapshot = {
            ...(saved && !dirty ? saved : { stowed: snapshot.stowed }),
            loaded: true,
          };
          notify();
        },
        () => {
          snapshot = { stowed: snapshot.stowed, loaded: true };
          notify();
        },
      );
    } else {
      snapshot = { stowed: snapshot.stowed, loaded: true };
    }
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Updates and persists the unified canvas toolbar's open/stowed state. */
export function saveCanvasToolbarState(next: CanvasToolbarState) {
  if (snapshot.stowed === next.stowed && snapshot.loaded && dirty) return;
  snapshot = { ...next, loaded: true };
  dirty = true;
  notify();
  void window.scope?.saveCanvasToolbar?.(next).catch(() => {});
}

/** Opens the unified toolbar if it is currently stowed. */
export function openCanvasToolbar() {
  if (!snapshot.stowed) return;
  saveCanvasToolbarState({ stowed: false });
}

/** Saved open/stowed state of the unified canvas toolbar. Starts expanded by default. */
export function useToolbarState() {
  const current = useSyncExternalStore(subscribe, () => snapshot);
  return {
    toolbar: current,
    loaded: current.loaded,
    save: saveCanvasToolbarState,
    open: openCanvasToolbar,
  };
}
