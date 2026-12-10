import { useEffect, useMemo, useState, type ComponentProps } from "react";
import { cn } from "cn";
import { GripHorizontal, MoveDiagonal2 } from "lucide-react";
import { buttonVariants } from "./components/ui/button.tsx";
import { DialogContent, DialogTitle } from "./components/ui/dialog.tsx";
import {
  FloatingWindow,
  FloatingWindowMoveHandle,
  FloatingWindowResizeHandle,
  FloatingWindowTitlebar,
  type FloatingBox,
  type FloatingResizeEdge,
} from "./primitives/floating-window-react.tsx";

type Viewport = { width: number; height: number };

const MARGIN = 16;
const MIN_WIDTH = 480;
const MIN_HEIGHT = 360;
const ALL_EDGES: readonly FloatingResizeEdge[] = ["n", "ne", "e", "se", "s", "sw", "w", "nw"];
const STRIP_EDGES: readonly FloatingResizeEdge[] = ["n", "ne", "e", "s", "sw", "w", "nw"];

function viewportSize(): Viewport {
  return { width: window.innerWidth, height: window.innerHeight };
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(Math.max(value, minimum), maximum);
}

function fitBox(box: FloatingBox, viewport: Viewport): FloatingBox {
  const availableWidth = Math.max(1, viewport.width - MARGIN * 2);
  const availableHeight = Math.max(1, viewport.height - MARGIN * 2);
  const width = clamp(box.width, Math.min(MIN_WIDTH, availableWidth), availableWidth);
  const height = clamp(box.height, Math.min(MIN_HEIGHT, availableHeight), availableHeight);
  return {
    x: clamp(box.x, MARGIN, Math.max(MARGIN, viewport.width - MARGIN - width)),
    y: clamp(box.y, MARGIN, Math.max(MARGIN, viewport.height - MARGIN - height)),
    width,
    height,
  };
}

function defaultBox(viewport: Viewport): FloatingBox {
  const width = Math.round(Math.min(1100, Math.max(640, viewport.width * 0.85)));
  const height = Math.round(Math.max(620, viewport.height * 0.85));
  return {
    x: Math.round((viewport.width - width) / 2),
    y: Math.round((viewport.height - height) / 2),
    width,
    height,
  };
}

export function SettingsDialog({
  children,
  finalFocus,
}: Pick<ComponentProps<typeof DialogContent>, "children" | "finalFocus">) {
  const [viewport, setViewport] = useState(viewportSize);
  const [customBox, setCustomBox] = useState<FloatingBox | null>(null);
  const box = useMemo(
    () => fitBox(customBox ?? defaultBox(viewport), viewport),
    [customBox, viewport],
  );

  useEffect(() => {
    function handleResize() {
      setViewport(viewportSize());
    }
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  return (
    <DialogContent
      className="settings-dialog"
      initialFocus=".settings-search input"
      finalFocus={finalFocus}
      render={
        <FloatingWindow
          box={box}
          onBoxChange={(next) => setCustomBox(next)}
          bounds="viewport"
          margin={MARGIN}
          min={{ width: MIN_WIDTH, height: MIN_HEIGHT }}
          resizable={ALL_EDGES}
          maximizable={false}
          keyStep={10}
          keyLargeStep={40}
          label="Settings"
        />
      }
    >
      <FloatingWindowTitlebar className="fm-dialog-head">
        <FloatingWindowMoveHandle
          className={cn(
            buttonVariants({ variant: "ghost", size: "icon-sm" }),
            "settings-dialog-move",
          )}
          aria-label="Move Settings"
          title="Drag to move. Arrow keys move when focused; Shift moves farther."
        >
          <GripHorizontal aria-hidden="true" />
        </FloatingWindowMoveHandle>
        <DialogTitle>Settings</DialogTitle>
      </FloatingWindowTitlebar>
      {children}
      <div className="settings-dialog-footer" />
      {STRIP_EDGES.map((edge) => (
        <FloatingWindowResizeHandle
          key={edge}
          id={edge}
          edge={edge}
          className="settings-dialog-resize"
          data-edge={edge}
          render={({ type: _type, ...props }) => (
            <div {...props} aria-hidden="true" tabIndex={-1} />
          )}
        />
      ))}
      <FloatingWindowResizeHandle
        id="se"
        edge="se"
        className={cn(
          buttonVariants({ variant: "ghost", size: "icon-sm" }),
          "settings-dialog-resize",
        )}
        data-edge="se"
        aria-label="Resize Settings"
        title="Drag to resize. Arrow keys resize when focused; Shift resizes farther."
      >
        <MoveDiagonal2 aria-hidden="true" />
      </FloatingWindowResizeHandle>
    </DialogContent>
  );
}
