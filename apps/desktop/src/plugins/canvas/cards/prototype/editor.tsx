import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { TriangleAlert, X, ZoomIn, ZoomOut } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../../renderer/components/ui/select.tsx";
import type { CardContent } from "../../contract.ts";
import type { CardEditorProps } from "../views.ts";
import { assemblePrototypeHtml, prototypeParts, startScreen } from "./assemble.ts";
import type { PrototypeViewport } from "./contract.ts";
import {
  PROTOTYPE_ASSETS,
  PROTOTYPE_FRAME_POLICY,
  PROTOTYPE_SANDBOX,
  PROTOTYPE_VIEWPORT_SIZES,
} from "./frame.ts";
import "./style.css";

const ERROR_LIMIT = 50;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
const MIN_ZOOM = ZOOM_STEPS[0];
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];

function stepZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((step) => step > current + 0.005) ?? MAX_ZOOM;
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--)
    if (ZOOM_STEPS[i] < current - 0.005) return ZOOM_STEPS[i];
  return MIN_ZOOM;
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  (target instanceof HTMLElement && target.isContentEditable);

const contentIds = new WeakMap<CardContent, number>();
let nextContentId = 0;

function contentKey(content: CardContent): number {
  let id = contentIds.get(content);
  if (id === undefined) {
    id = ++nextContentId;
    contentIds.set(content, id);
  }
  return id;
}

const VIEWPORTS: Record<PrototypeViewport, { label: string; size?: readonly [number, number] }> = {
  fit: { label: "Fit" },
  desktop: { label: "Desktop 1280×800", size: PROTOTYPE_VIEWPORT_SIZES.desktop },
  mobile: { label: "Mobile 390×844", size: PROTOTYPE_VIEWPORT_SIZES.mobile },
};

const VIEWPORT_ITEMS: { value: PrototypeViewport; label: string }[] = [
  { value: "fit", label: VIEWPORTS.fit.label },
  { value: "desktop", label: VIEWPORTS.desktop.label },
  { value: "mobile", label: VIEWPORTS.mobile.label },
];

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
function useStageScale(stage: RefObject<HTMLDivElement | null>, size?: readonly [number, number]) {
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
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
        <div className="prototype-error-list fm-dark" role="log" aria-label="Prototype errors">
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

function useZoomGestures(
  stage: RefObject<HTMLDivElement | null>,
  active: boolean,
  scale: number,
  setManualZoom: (zoom: number | null) => void,
) {
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTyping(event.target) || !(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.key === "0") {
        event.preventDefault();
        setManualZoom(null);
        return;
      }
      const direction = ["+", "="].includes(event.key) ? 1 : event.key === "-" ? -1 : 0;
      if (!direction) return;
      event.preventDefault();
      setManualZoom(stepZoom(scaleRef.current, direction));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, setManualZoom]);
  useEffect(() => {
    const element = stage.current;
    if (!element || !active) return;
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      const next = Math.min(
        MAX_ZOOM,
        Math.max(MIN_ZOOM, scaleRef.current * Math.exp(-event.deltaY / 200)),
      );
      setManualZoom(next);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [stage, active, setManualZoom]);
}

function ZoomControls({
  scale,
  manual,
  framed,
  onStep,
  onReset,
}: {
  scale: number;
  manual: boolean;
  framed: boolean;
  onStep: (direction: 1 | -1) => void;
  onReset: () => void;
}) {
  return (
    <div className="prototype-zoom" role="group" aria-label="Zoom">
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Zoom out"
        title="Zoom out · Ctrl+−"
        disabled={scale <= MIN_ZOOM + 0.005}
        onClick={() => onStep(-1)}
      >
        <ZoomOut />
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="prototype-zoom-level"
        aria-label="Reset zoom"
        title={framed ? "Fit viewport · Ctrl+0" : "Reset zoom to 100% · Ctrl+0"}
        disabled={!manual}
        onClick={onReset}
      >
        {Math.round(scale * 100)}%
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Zoom in"
        title="Zoom in · Ctrl+="
        disabled={scale >= MAX_ZOOM - 0.005}
        onClick={() => onStep(1)}
      >
        <ZoomIn />
      </Button>
    </div>
  );
}

function frameStyleFor(
  size: readonly [number, number] | undefined,
  scale: number,
): CSSProperties | undefined {
  if (size) return { width: size[0], height: size[1], transform: `scale(${scale})` };
  if (scale === 1) return undefined;
  return {
    position: "absolute",
    top: 0,
    left: 0,
    width: `${100 / scale}%`,
    height: `${100 / scale}%`,
    transform: `scale(${scale})`,
    transformOrigin: "0 0",
  };
}

/**
 * A UI prototype running live in a sandboxed frame with an opaque origin. Content changes and
 * Reload rebuild the document, so the prototype's own state starts over.
 */
export function PrototypeEditor({ content, tools, active }: CardEditorProps) {
  const parts = useMemo(() => prototypeParts(content), [content]);
  const [viewport, setViewport] = useState(parts.meta.viewport);
  const [manualZoom, setManualZoom] = useState<number | null>(null);
  useEffect(() => {
    setViewport(parts.meta.viewport);
    setManualZoom(null);
  }, [parts.meta.viewport]);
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
  // Remount the sandboxed frame whenever the document rebuilds; updating srcDoc in place on a
  // sandboxed iframe in Electron 45.6+ leaves the new document unlaid out (0x0).
  const frameKey = `${reloads}:${contentKey(content)}`;
  // A rebuilt document opens on the screen that was showing, while it still exists.
  const srcDoc = useMemo(
    () =>
      assemblePrototypeHtml(content, {
        assetBaseUrl: PROTOTYPE_ASSETS,
        activeScreen: shownScreen.current,
      }),
    [content, reloads],
  );
  useEffect(reports.restart, [frameKey]);
  const current = startScreen(parts, screen);
  const { size } = VIEWPORTS[viewport];
  const fitScale = useStageScale(stage, size);
  const scale = manualZoom ?? (size ? fitScale : 1);
  useZoomGestures(stage, active, scale, setManualZoom);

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
              <Select
                items={parts.screens.map((item) => ({
                  value: item.name,
                  label: item.title ?? item.name,
                }))}
                value={current ?? null}
                onValueChange={(next) => {
                  if (next) navigate(next);
                }}
              >
                <SelectTrigger size="sm" aria-label="Screen" data-value={current ?? ""}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {parts.screens.map((item) => (
                    <SelectItem key={item.name} value={item.name}>
                      {item.title ?? item.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Select
              items={VIEWPORT_ITEMS}
              value={viewport}
              onValueChange={(next) => {
                if (!next) return;
                setViewport(next);
                setManualZoom(null);
              }}
            >
              <SelectTrigger size="sm" aria-label="Viewport">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {VIEWPORT_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <ZoomControls
              scale={scale}
              manual={manualZoom !== null}
              framed={Boolean(size)}
              onStep={(direction) => setManualZoom(stepZoom(scale, direction))}
              onReset={() => setManualZoom(null)}
            />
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
            key={frameKey}
            ref={frame}
            className="prototype-frame"
            title="Prototype"
            sandbox={PROTOTYPE_SANDBOX}
            {...{ csp: PROTOTYPE_FRAME_POLICY }}
            srcDoc={srcDoc}
            style={frameStyleFor(size, scale)}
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
