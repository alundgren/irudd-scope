import { useCallback, useEffect, useMemo, useRef } from "react";

const DEFAULT_BUTTONS: readonly number[] = [0];

export type PointerDragEvent = globalThis.PointerEvent;

export type PointerDragStartEvent = {
  readonly button: number;
  readonly buttons: number;
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  readonly clientX: number;
  readonly clientY: number;
};

export type PointerDragOptions = {
  /** Mouse buttons allowed to start the drag. Defaults to primary button (`[0]`). */
  buttons?: readonly number[];
  /** Element that holds pointer capture. Defaults to the `element` passed to start. */
  captureTarget?: Element | null;
  /** CSS pixel distance before the drag starts and captures the pointer. Defaults to `0`. */
  threshold?: number;
  /** Cancel the drag on Escape and stop propagation. Defaults to `true`. */
  cancelOnEscape?: boolean;
  /** Runs once when the drag begins (immediately when `threshold` is `0`). */
  onStart?: (event: PointerDragEvent | PointerDragStartEvent) => void;
  /** Runs on pointer movement while the drag is active. */
  onMove: (event: PointerDragEvent) => void;
  /** Runs once on normal pointer release after the drag has started. */
  onEnd?: (event: PointerDragEvent) => void;
  /** Runs once on cancel, lost capture, blur, visibility loss, Escape, or cleanup. */
  onCancel?: () => void;
};

export type PointerDragHandle = {
  cancel: () => void;
  active: () => boolean;
};

function canStart(event: PointerDragStartEvent, buttons: readonly number[]): boolean {
  return event.isPrimary && buttons.includes(event.button);
}

function tryCapture(target: Element, pointerId: number): boolean {
  try {
    target.setPointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}

function tryRelease(target: Element, pointerId: number) {
  try {
    if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
  } catch {
    // Capture may already be gone when the element detaches or a native view steals focus.
  }
}

/**
 * Starts a pointer-capture drag session with guaranteed cleanup on release, cancel,
 * lost pointer capture, window blur, document hide, Escape, and explicit teardown.
 */
export function startPointerDrag(
  element: Element,
  down: PointerDragStartEvent,
  options: PointerDragOptions,
): PointerDragHandle | null {
  const allowed = options.buttons ?? DEFAULT_BUTTONS;
  if (!canStart(down, allowed)) return null;

  const target = options.captureTarget ?? element;
  const doc = element.ownerDocument;
  const win = doc.defaultView ?? window;
  const pointerId = down.pointerId;
  const threshold = options.threshold ?? 0;
  const escapeEnabled = options.cancelOnEscape !== false;

  let done = false;
  let started = false;
  let captured = false;

  function teardown() {
    if (done) return;
    done = true;
    doc.removeEventListener("pointermove", onMove);
    doc.removeEventListener("pointerup", onUp);
    doc.removeEventListener("pointercancel", onCancelEvent);
    doc.removeEventListener("visibilitychange", onVisibility);
    doc.removeEventListener("lostpointercapture", onLostCapture);
    target.removeEventListener("lostpointercapture", onLostCapture);
    win.removeEventListener("blur", cancel);
    if (escapeEnabled) win.removeEventListener("keydown", onKeyDown, true);
    if (captured) {
      captured = false;
      tryRelease(target, pointerId);
    }
  }

  function begin(event: PointerDragEvent | PointerDragStartEvent) {
    started = true;
    options.onStart?.(event);
    if (!done) captured = tryCapture(target, pointerId);
  }

  function cancel() {
    if (done) return;
    const wasStarted = started;
    teardown();
    if (wasStarted) options.onCancel?.();
  }

  function onMove(event: PointerDragEvent) {
    if (done || event.pointerId !== pointerId) return;
    if (event.pointerType === "mouse" && down.buttons !== 0 && event.buttons === 0) {
      cancel();
      return;
    }
    if (!started) {
      if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < threshold)
        return;
      begin(event);
      if (done) return;
    }
    options.onMove(event);
  }

  function onUp(event: PointerDragEvent) {
    if (done || event.pointerId !== pointerId) return;
    const wasStarted = started;
    teardown();
    if (wasStarted) options.onEnd?.(event);
  }

  function onCancelEvent(event: PointerDragEvent) {
    if (event.pointerId === pointerId) cancel();
  }

  function onLostCapture(event: Event) {
    if ((event as PointerDragEvent).pointerId === pointerId) cancel();
  }

  function onVisibility() {
    if (doc.visibilityState !== "visible") cancel();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  doc.addEventListener("pointermove", onMove);
  doc.addEventListener("pointerup", onUp);
  doc.addEventListener("pointercancel", onCancelEvent);
  doc.addEventListener("visibilitychange", onVisibility);
  doc.addEventListener("lostpointercapture", onLostCapture);
  target.addEventListener("lostpointercapture", onLostCapture);
  win.addEventListener("blur", cancel);
  if (escapeEnabled) win.addEventListener("keydown", onKeyDown, true);

  if (threshold <= 0) begin(down);

  return { cancel, active: () => !done };
}

/** Owns a single active pointer drag for a component and cancels it automatically on unmount. */
export function usePointerDrag() {
  const current = useRef<PointerDragHandle | null>(null);

  const cancel = useCallback(() => {
    const handle = current.current;
    current.current = null;
    handle?.cancel();
  }, []);

  const start = useCallback(
    (
      element: Element | null | undefined,
      event: PointerDragStartEvent,
      options: PointerDragOptions,
    ): boolean => {
      if (!element || !canStart(event, options.buttons ?? DEFAULT_BUTTONS)) return false;
      cancel();
      const handle = startPointerDrag(element, event, {
        ...options,
        onEnd(endEvent) {
          if (current.current === handle) current.current = null;
          options.onEnd?.(endEvent);
        },
        onCancel() {
          if (current.current === handle) current.current = null;
          options.onCancel?.();
        },
      });
      if (!handle) return false;
      current.current = handle;
      return true;
    },
    [cancel],
  );

  const isActive = useCallback(() => Boolean(current.current?.active()), []);

  useEffect(() => cancel, [cancel]);

  return useMemo(() => ({ start, cancel, isActive }), [start, cancel, isActive]);
}
