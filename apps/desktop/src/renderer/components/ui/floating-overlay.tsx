import { useMemo, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { OverlayPosition } from "../../../workspace/contract.ts";
import { FloatingWindow, type FloatingBox } from "../../primitives/floating-window-react.tsx";

const OVERLAY_KEYS = new Set(["Home", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);

function isHandledOverlayKey(event: KeyboardEvent<HTMLElement>, disabled: boolean): boolean {
  if (disabled || event.target !== event.currentTarget) return false;
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  return OVERLAY_KEYS.has(event.key);
}

export function FloatingOverlay({
  as = "div",
  className,
  label,
  ariaLabel,
  position,
  onPosition,
  children,
  style,
  disabled = false,
  onActivate,
  onKeyDown,
}: {
  as?: "div" | "aside";
  className: string;
  label: string;
  ariaLabel?: string;
  position?: OverlayPosition;
  onPosition: (position: OverlayPosition | undefined) => void;
  children: ReactNode;
  style?: CSSProperties;
  disabled?: boolean;
  onActivate?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  const box = useMemo<FloatingBox | null>(
    () => (position ? { x: position.x, y: position.y, width: 1, height: 1 } : null),
    [position?.x, position?.y],
  );

  return (
    <FloatingWindow
      render={as === "aside" ? <aside /> : undefined}
      box={box}
      onBoxChange={(next) => {
        onPosition(next ? { x: Math.max(0, next.x), y: Math.max(0, next.y) } : undefined);
      }}
      bounds="parent"
      sizing="auto"
      resizable={false}
      maximizable={false}
      dragFromFrame
      keyStep={10}
      keyLargeStep={40}
      disabled={disabled}
      onActivate={onActivate}
      label={label}
      aria-label={ariaLabel ?? `Move ${label}`}
      aria-description={
        disabled
          ? undefined
          : "Drag the frame to move. Arrow keys move; Shift moves farther. Home resets position."
      }
      className={`${className} ${disabled ? "" : "floating-overlay"}`}
      style={style}
      onKeyDown={
        onKeyDown
          ? (event) => {
              if (!event.defaultPrevented && !isHandledOverlayKey(event, disabled)) {
                onKeyDown(event);
              }
            }
          : undefined
      }
    >
      {children}
    </FloatingWindow>
  );
}
