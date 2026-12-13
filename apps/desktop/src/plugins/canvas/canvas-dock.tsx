import { useCallback, useEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, MessageSquare, SlidersHorizontal } from "lucide-react";

const DRAG_THRESHOLD_PX = 16;

/**
 * Supports both clicking and horizontal pull/push dragging on a right-edge brass latch
 * without firing a duplicate toggle on the trailing click after a drag.
 */
function useRightEdgeLatch(open: boolean, onOpenChange: (open: boolean) => void) {
  const openRef = useRef(open);
  openRef.current = open;
  const onChangeRef = useRef(onOpenChange);
  onChangeRef.current = onOpenChange;

  const dragRef = useRef<{ pointerId: number; startX: number; startY: number } | null>(null);
  const suppressClickRef = useRef(false);
  const clearSuppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const clearSuppressTimer = useCallback(() => {
    if (clearSuppressTimerRef.current !== null) {
      clearTimeout(clearSuppressTimerRef.current);
      clearSuppressTimerRef.current = null;
    }
  }, []);

  const stopTracking = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    dragRef.current = null;
  }, []);

  useEffect(
    () => () => {
      stopTracking();
      clearSuppressTimer();
    },
    [stopTracking, clearSuppressTimer],
  );

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return;
      stopTracking();
      clearSuppressTimer();
      suppressClickRef.current = false;
      const pointerId = event.pointerId;
      dragRef.current = { pointerId, startX: event.clientX, startY: event.clientY };

      const onMove = (move: globalThis.PointerEvent) => {
        const current = dragRef.current;
        if (!current || move.pointerId !== current.pointerId) return;
        const dx = move.clientX - current.startX;
        const dy = move.clientY - current.startY;
        if (Math.abs(dx) < DRAG_THRESHOLD_PX || Math.abs(dx) <= Math.abs(dy)) return;
        const nextOpen = dx < 0;
        suppressClickRef.current = true;
        document.removeEventListener("pointermove", onMove);
        if (nextOpen !== openRef.current) onChangeRef.current(nextOpen);
      };

      const onEnd = (end: globalThis.PointerEvent) => {
        if (dragRef.current?.pointerId !== end.pointerId) return;
        stopTracking();
        if (suppressClickRef.current) {
          // Clear on the next tick so a trailing click is suppressed, while releasing off the
          // button never leaves keyboard activation blocked.
          clearSuppressTimerRef.current = setTimeout(() => {
            clearSuppressTimerRef.current = null;
            suppressClickRef.current = false;
          }, 0);
        }
      };

      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onEnd);
      document.addEventListener("pointercancel", onEnd);
      cleanupRef.current = () => {
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onEnd);
        document.removeEventListener("pointercancel", onEnd);
      };
    },
    [stopTracking, clearSuppressTimer],
  );

  const onClick = useCallback(() => {
    if (suppressClickRef.current) {
      clearSuppressTimer();
      suppressClickRef.current = false;
      return;
    }
    onChangeRef.current(!openRef.current);
  }, [clearSuppressTimer]);

  return { onPointerDown, onClick };
}

/** Top-right cast-iron pocket with solid brass plunger toggling Card Chat. */
export function ChatLatch({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const label = open ? "Hide chat" : "Show chat";
  const gesture = useRightEdgeLatch(open, onOpenChange);

  return (
    <div className="canvas-chat-latch">
      <button
        type="button"
        className="canvas-chat-plunger"
        aria-expanded={open}
        aria-label={label}
        title={label}
        {...gesture}
      >
        <MessageSquare className="canvas-latch-icon" aria-hidden="true" />
        {open ? (
          <ChevronRight className="canvas-latch-chevron" aria-hidden="true" />
        ) : (
          <ChevronLeft className="canvas-latch-chevron" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

/**
 * Bottom-right unified telescoping brushed-aluminium toolbar mated to a full-height
 * solid brass end-cap across a single 1 px joint.
 */
export function CanvasDock({
  label,
  stowed,
  ready = true,
  onStowedChange,
  children,
}: {
  label: string;
  stowed: boolean;
  ready?: boolean;
  onStowedChange: (stowed: boolean) => void;
  children: ReactNode;
}) {
  const open = !stowed;
  const capLabel = stowed ? "Show tools" : "Hide tools";
  const gesture = useRightEdgeLatch(open, (nextOpen) => onStowedChange(!nextOpen));

  return (
    <div
      className="canvas-dock"
      data-ready={ready ? "true" : undefined}
      data-stowed={stowed ? "true" : undefined}
    >
      <div
        className="canvas-dock-clip"
        aria-hidden={stowed || undefined}
        inert={stowed ? true : undefined}
      >
        <div className="canvas-dock-bar fm-light" role="toolbar" aria-label={label}>
          {children}
        </div>
      </div>
      <button
        type="button"
        className="canvas-dock-cap"
        aria-expanded={open}
        aria-label={capLabel}
        title={capLabel}
        {...gesture}
      >
        <SlidersHorizontal className="canvas-latch-icon" aria-hidden="true" />
        {stowed ? (
          <ChevronLeft className="canvas-latch-chevron" aria-hidden="true" />
        ) : (
          <ChevronRight className="canvas-latch-chevron" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
