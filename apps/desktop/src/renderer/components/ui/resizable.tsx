import {
  Resizable as ResizablePrimitive,
  ResizableHandle as ResizableHandlePrimitive,
  ResizablePanel as ResizablePanelPrimitive,
  createResizableController,
  type ResizableHandleState,
  type ResizablePanelState,
  type ResizableState,
} from "@ui-sdk/react/resizable";
import { cn } from "cn";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

// Omit localStorage persistence props; Scope persists workspace layout in SQLite.
type ResizableProps = Omit<
  React.ComponentProps<typeof ResizablePrimitive>,
  "autoSaveId" | "storage"
>;

function Resizable({ className, ...props }: ResizableProps) {
  return (
    <ResizablePrimitive
      className={mergeClass<ResizableState>("fm-resizable", className)}
      {...props}
    />
  );
}

function ResizablePanel({
  className,
  ...props
}: React.ComponentProps<typeof ResizablePanelPrimitive>) {
  return (
    <ResizablePanelPrimitive
      className={mergeClass<ResizablePanelState>("fm-resizable-panel", className)}
      {...props}
    />
  );
}

function ResizableHandle({
  className,
  ...props
}: React.ComponentProps<typeof ResizableHandlePrimitive>) {
  return (
    <ResizableHandlePrimitive
      className={mergeClass<ResizableHandleState>("fm-resizable-handle", className)}
      {...props}
    />
  );
}

export { Resizable, ResizableHandle, ResizablePanel, createResizableController };
