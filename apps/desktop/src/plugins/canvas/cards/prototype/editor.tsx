import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { RotateCw, TriangleAlert, X } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "../../../../renderer/components/ui/native-select.tsx";
import type { CardEditorProps } from "../views.ts";
import { assemblePrototypeHtml, prototypeParts, startScreen } from "./assemble.ts";
import type { PrototypeViewport } from "./contract.ts";
import "./style.css";

/** Where sandboxed frames load the ui-sdk bundle; see renderer-content.ts. */
const ASSETS = "scope://ui-sdk/";
// The scope scheme cannot tell which frame asked for a file, so this policy is what keeps a
// prototype to the ui-sdk bundle and out of the application's own files at scope://app.
const FRAME_POLICY = [
  "default-src 'none'",
  "script-src scope://ui-sdk 'unsafe-inline'",
  "style-src scope://ui-sdk 'unsafe-inline'",
  "connect-src scope://ui-sdk",
  "font-src scope://ui-sdk data:",
  "img-src data: blob:",
  "media-src data: blob:",
].join("; ");
const ERROR_LIMIT = 50;

const VIEWPORTS: Record<PrototypeViewport, { label: string; size?: [number, number] }> = {
  fit: { label: "Fit" },
  desktop: { label: "Desktop 1280×800", size: [1280, 800] },
  mobile: { label: "Mobile 390×844", size: [390, 844] },
};

type FrameMessage = { type?: unknown; screen?: unknown; message?: unknown };

/**
 * Follows what the prototype's runtime reports: whether it listens for commands yet, the screen
 * it shows and its uncaught errors.
 */
function useFrameReports(
  frame: RefObject<HTMLIFrameElement | null>,
  onScreen: (name: string) => void,
) {
  const [errors, setErrors] = useState<string[]>([]);
  const ready = useRef(false);
  const screen = useRef(onScreen);
  screen.current = onScreen;
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = (event.data ?? {}) as FrameMessage;
      if (data.type === "prototype:ready") ready.current = true;
      if (data.type === "prototype:navigate" && typeof data.screen === "string")
        screen.current(data.screen);
      if (data.type === "prototype:error")
        setErrors((errors) => [...errors, String(data.message)].slice(-ERROR_LIMIT));
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [frame]);
  return {
    errors,
    ready,
    clear: () => setErrors([]),
    /** For a rebuilt document, which reports again from the start. */
    restart: () => {
      ready.current = false;
      setErrors([]);
    },
  };
}

/** Scales a fixed viewport down until it fits the stage, centered on the backdrop. */
function useStageScale(stage: RefObject<HTMLDivElement | null>, size?: [number, number]) {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const element = stage.current;
    if (!element || !size) return setScale(1);
    const fit = () => {
      const room = 48;
      setScale(
        Math.min(
          1,
          (element.clientWidth - room) / size[0],
          (element.clientHeight - room) / size[1],
        ),
      );
    };
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    fit();
    return () => observer.disconnect();
  }, [stage, size?.[0], size?.[1]]);
  return Math.max(0.1, scale);
}

function ErrorIndicator({ errors, onClear }: { errors: string[]; onClear: () => void }) {
  const [open, setOpen] = useState(false);
  const count = `${errors.length} ${errors.length === 1 ? "error" : "errors"}`;
  return (
    <div className="prototype-errors">
      <Button
        size="sm"
        variant="ghost"
        className="prototype-error-button"
        aria-expanded={open}
        title={errors.at(-1)}
        onClick={() => setOpen(!open)}
      >
        <TriangleAlert /> {count}
      </Button>
      {open && (
        <div className="prototype-error-list" role="log" aria-label="Prototype errors">
          <ol>
            {errors.map((error, index) => (
              <li key={index}>{error}</li>
            ))}
          </ol>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Clear prototype errors"
            onClick={() => {
              setOpen(false);
              onClear();
            }}
          >
            <X />
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * A UI prototype running live in a sandboxed frame with an opaque origin. Content changes and
 * Reload rebuild the document, so the prototype's own state starts over.
 */
export function PrototypeEditor({ content, tools }: CardEditorProps) {
  const parts = useMemo(() => prototypeParts(content), [content]);
  const [viewport, setViewport] = useState(parts.meta.viewport);
  useEffect(() => setViewport(parts.meta.viewport), [parts.meta.viewport]);
  const [reloads, setReloads] = useState(0);
  const [screen, setScreen] = useState<string>();
  const shownScreen = useRef<string>(undefined);
  const frame = useRef<HTMLIFrameElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const show = (name: string) => {
    shownScreen.current = name;
    setScreen(name);
  };
  const reports = useFrameReports(frame, show);
  // A rebuilt document opens on the screen that was showing, while it still exists.
  const srcDoc = useMemo(
    () =>
      assemblePrototypeHtml(content, { assetBaseUrl: ASSETS, activeScreen: shownScreen.current }),
    [content, reloads],
  );
  useEffect(reports.restart, [srcDoc, reloads]);
  const current = startScreen(parts, screen);
  const { size } = VIEWPORTS[viewport];
  const scale = useStageScale(stage, size);

  // The menu follows the frame's own report, so it never names a screen the frame isn't showing.
  // Before the runtime listens, the frame starts over on the chosen screen instead.
  function navigate(name: string) {
    if (reports.ready.current)
      return frame.current?.contentWindow?.postMessage(
        { type: "prototype:screen", id: crypto.randomUUID(), input: name },
        "*",
      );
    show(name);
    setReloads((reloads) => reloads + 1);
  }

  return (
    <div className="prototype-editor">
      {tools &&
        createPortal(
          <div className="prototype-tools" role="group" aria-label="Prototype">
            {parts.screens.length > 1 && (
              <NativeSelect
                size="sm"
                aria-label="Screen"
                value={current}
                onChange={(event) => navigate(event.currentTarget.value)}
              >
                {parts.screens.map((screen) => (
                  <NativeSelectOption key={screen.name} value={screen.name}>
                    {screen.title ?? screen.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
            <NativeSelect
              size="sm"
              aria-label="Viewport"
              value={viewport}
              onChange={(event) => setViewport(event.currentTarget.value as PrototypeViewport)}
            >
              {Object.entries(VIEWPORTS).map(([id, { label }]) => (
                <NativeSelectOption key={id} value={id}>
                  {label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Button
              size="sm"
              variant="ghost"
              title="Start the prototype over"
              onClick={() => setReloads(reloads + 1)}
            >
              <RotateCw /> Reload
            </Button>
            {/* Mounted only while there are errors, so each new batch starts closed. */}
            {reports.errors.length > 0 && (
              <ErrorIndicator errors={reports.errors} onClear={reports.clear} />
            )}
          </div>,
          tools,
        )}
      <div
        ref={stage}
        className={`prototype-stage${size ? " prototype-stage-framed" : ""}`}
        data-viewport={viewport}
      >
        <div
          className="prototype-viewport"
          style={size ? { width: size[0] * scale, height: size[1] * scale } : undefined}
        >
          <iframe
            key={reloads}
            ref={frame}
            className="prototype-frame"
            title="Prototype"
            sandbox="allow-scripts allow-forms"
            {...{ csp: FRAME_POLICY }}
            srcDoc={srcDoc}
            style={
              size ? { width: size[0], height: size[1], transform: `scale(${scale})` } : undefined
            }
          />
        </div>
        {!Object.keys(content).length && (
          <p className="prototype-empty content-notice" role="status">
            This prototype has no screens yet.
          </p>
        )}
      </div>
    </div>
  );
}
