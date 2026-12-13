import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "cn";
import { ArrowDownRight, Maximize2, Minimize2, X } from "lucide-react";
import { Button, buttonVariants } from "./button.tsx";
import {
  FloatingWindow,
  FloatingWindowContent,
  FloatingWindowMaximizeTrigger,
  FloatingWindowResizeHandle,
  FloatingWindowShield,
  FloatingWindowTitlebar,
} from "../../primitives/floating-window-react.tsx";

const SE_RESIZE = ["se"] as const;
const MIN_SIZE = { width: 360, height: 240 };

export type ContentWindowProps = {
  title: string;
  srcDoc: string;
  frameName: string;
  frameKey?: string;
  sandbox?: string;
  csp?: string;
  zIndex: number;
  attach: (element: HTMLIFrameElement | null) => void;
  onActivate: () => void;
  onClose: () => Promise<void> | void;
  onError?: (error: string) => void;
  label?: string;
  moveLabel?: string;
  maximizeLabel?: string;
  restoreLabel?: string;
  closeLabel?: string;
  resizeLabel?: string;
  className?: string;
  maximizedClassName?: string;
  toolbarClassName?: string;
  documentClassName?: string;
  resizeClassName?: string;
};

function resolveLabels(props: ContentWindowProps) {
  const base = props.label ?? "content window";
  return {
    move: props.moveLabel ?? `Move ${base}`,
    maximize: props.maximizeLabel ?? `Maximize ${base}`,
    restore: props.restoreLabel ?? `Restore ${base}`,
    close: props.closeLabel ?? `Close ${base}`,
    resize: props.resizeLabel ?? `Resize ${base}`,
  };
}

function resolveClasses(props: ContentWindowProps) {
  return {
    root: props.className ?? "scope-content-window",
    maximized: props.maximizedClassName ?? "scope-content-maximized",
    toolbar: props.toolbarClassName ?? "scope-content-toolbar",
    document: props.documentClassName ?? "scope-content-document",
    resize: props.resizeClassName ?? "scope-content-resize",
  };
}

function isEscapeToClose(event: KeyboardEvent<HTMLElement>): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  const root = event.currentTarget;
  return !root.hasAttribute("data-dragging") && !root.hasAttribute("data-resizing");
}

export function ContentWindow(props: ContentWindowProps) {
  const {
    title,
    srcDoc,
    frameName,
    frameKey,
    sandbox,
    csp,
    zIndex,
    attach,
    onActivate,
    onClose,
    onError,
  } = props;
  const labels = resolveLabels(props);
  const classes = resolveClasses(props);
  const [maximized, setMaximized] = useState(false);
  const [closing, setClosing] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeButton.current?.focus();
  }, []);

  async function close() {
    if (closing) return;
    setClosing(true);
    try {
      await onClose();
    } catch (failure) {
      onError?.(failure instanceof Error ? failure.message : "Could not close this window.");
    } finally {
      setClosing(false);
    }
  }

  return (
    <FloatingWindow
      bounds="parent"
      min={MIN_SIZE}
      resizable={SE_RESIZE}
      dragFromFrame
      maximized={maximized}
      onMaximizedChange={setMaximized}
      keyStep={10}
      keyLargeStep={40}
      onActivate={onActivate}
      label={title}
      aria-label={title}
      aria-description="Drag the title or frame to move, or use arrow keys. Shift moves further. Home resets."
      className={cn(classes.root, maximized && classes.maximized)}
      style={{ zIndex }}
      onKeyDown={(event) => {
        if (!isEscapeToClose(event)) return;
        event.preventDefault();
        event.stopPropagation();
        void close();
      }}
    >
      <section role="dialog" aria-label={title}>
        <FloatingWindowTitlebar render={<header />} className={classes.toolbar}>
          <h2 title={title}>{title}</h2>
          <FloatingWindowMaximizeTrigger
            className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
            aria-label={maximized ? labels.restore : labels.maximize}
            aria-pressed={undefined}
          >
            {maximized ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
          </FloatingWindowMaximizeTrigger>
          <Button
            ref={closeButton}
            variant="ghost"
            size="icon-sm"
            disabled={closing}
            aria-label={labels.close}
            onClick={() => void close()}
          >
            <X aria-hidden="true" />
          </Button>
        </FloatingWindowTitlebar>
        <FloatingWindowContent className="scope-content-body">
          <iframe
            key={frameKey}
            ref={attach}
            name={frameName}
            title={title}
            sandbox={sandbox}
            {...(csp ? { csp } : {})}
            className={cn("html-preview", classes.document)}
            data-floating-overlay-content
            srcDoc={srcDoc}
          />
          <FloatingWindowShield className="scope-content-shield" />
        </FloatingWindowContent>
        <FloatingWindowResizeHandle
          id="se"
          edge="se"
          className={cn(buttonVariants({ variant: "ghost", size: "icon-xs" }), classes.resize)}
          aria-label={labels.resize}
          title="Drag to resize. Arrow keys resize; Shift resizes farther."
        >
          <ArrowDownRight aria-hidden="true" />
        </FloatingWindowResizeHandle>
      </section>
    </FloatingWindow>
  );
}
