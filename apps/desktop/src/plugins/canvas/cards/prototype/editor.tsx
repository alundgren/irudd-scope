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
import { TriangleAlert, X } from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../../../renderer/components/ui/popover.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../../renderer/components/ui/select.tsx";
import {
  cameraToViewport,
  CanvasSurface,
  CanvasSurfaceGrid,
  CanvasSurfaceShield,
  CanvasSurfaceWorld,
  useCanvasSurfaceController,
  viewportToCamera,
  type CanvasSurfaceController,
} from "../../../../renderer/primitives/canvas-surface-react.tsx";
import { CanvasViewControls } from "../../board-bar.tsx";
import type { CanvasCamera, CardContent } from "../../contract.ts";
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

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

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

type FrameMessage = {
  type?: unknown;
  screen?: unknown;
  message?: unknown;
  kind?: unknown;
  deltaY?: unknown;
  x?: unknown;
  y?: unknown;
  width?: unknown;
  height?: unknown;
  key?: unknown;
  armed?: unknown;
  dx?: unknown;
  dy?: unknown;
};

/**
 * Follows what the prototype's runtime reports: whether it listens for commands yet, the screen
 * it shows and its uncaught errors.
 */
function useFrameReports(
  frame: RefObject<HTMLIFrameElement | null>,
  onScreen: (name: string) => void,
  onReady: () => void,
  onError?: () => void,
) {
  const [errors, setErrors] = useState<string[]>([]);
  const ready = useRef(false);
  const callbacks = useRef({ onScreen, onReady, onError });
  callbacks.current = { onScreen, onReady, onError };
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = (event.data ?? {}) as FrameMessage;
      if (data.type === "prototype:ready") {
        ready.current = true;
        callbacks.current.onReady();
      }
      if (data.type === "prototype:navigate" && typeof data.screen === "string")
        callbacks.current.onScreen(data.screen);
      if (data.type === "prototype:error") {
        setErrors((errors) => [...errors, String(data.message)].slice(-ERROR_LIMIT));
        callbacks.current.onError?.();
      }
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

function applyWheelMessage(
  data: FrameMessage,
  frame: HTMLIFrameElement,
  controller: CanvasSurfaceController,
) {
  if (
    !isFiniteNumber(data.deltaY) ||
    !isFiniteNumber(data.x) ||
    !isFiniteNumber(data.y) ||
    !isFiniteNumber(data.width) ||
    !isFiniteNumber(data.height) ||
    data.width <= 0 ||
    data.height <= 0
  ) {
    return;
  }
  const rect = frame.getBoundingClientRect();
  const clientX = rect.left + (data.x / data.width) * rect.width;
  const clientY = rect.top + (data.y / data.height) * rect.height;
  controller.bridge.zoomAt(Math.exp(-data.deltaY / 200), { x: clientX, y: clientY });
}

function applyKeyMessage(key: unknown, controller: CanvasSurfaceController, onReset: () => void) {
  if (typeof key !== "string") return;
  if (key === "0") {
    onReset();
    controller.bridge.rest();
  } else if (key === "+" || key === "=") {
    controller.bridge.zoomStep(1);
  } else if (key === "-" || key === "_") {
    controller.bridge.zoomStep(-1);
  }
}

function useCameraBridge(
  frame: RefObject<HTMLIFrameElement | null>,
  controller: CanvasSurfaceController,
  active: boolean,
  onReset: () => void,
) {
  const latest = useRef({ active, onReset });
  latest.current = { active, onReset };

  useEffect(() => {
    let panFrame = 0;
    let pendingDx = 0;
    let pendingDy = 0;

    const flushPan = () => {
      if (panFrame) {
        cancelAnimationFrame(panFrame);
        panFrame = 0;
      }
      const dx = pendingDx;
      const dy = pendingDy;
      pendingDx = 0;
      pendingDy = 0;
      if (dx !== 0 || dy !== 0) controller.bridge.panBy(dx, dy);
    };

    const release = () => {
      if (panFrame) {
        cancelAnimationFrame(panFrame);
        panFrame = 0;
      }
      pendingDx = 0;
      pendingDy = 0;
      controller.bridge.release();
    };

    const onMessage = (event: MessageEvent) => {
      const iframe = frame.current;
      if (!latest.current.active || !iframe || event.source !== iframe.contentWindow) return;
      const data = (event.data ?? {}) as FrameMessage;
      if (data.type !== "prototype:camera") return;

      if (data.kind === "wheel") return applyWheelMessage(data, iframe, controller);
      if (data.kind === "key") return applyKeyMessage(data.key, controller, latest.current.onReset);
      if (data.kind === "arm" && typeof data.armed === "boolean") {
        controller.bridge.arm(data.armed);
        return;
      }
      if (data.kind === "pan" && isFiniteNumber(data.dx) && isFiniteNumber(data.dy)) {
        pendingDx += data.dx;
        pendingDy += data.dy;
        if (!panFrame) panFrame = requestAnimationFrame(flushPan);
        return;
      }
      if (data.kind === "pan-end") {
        flushPan();
        controller.bridge.release();
      }
    };

    window.addEventListener("message", onMessage);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("blur", release);
      release();
    };
  }, [frame, controller]);
}

function ErrorIndicator({ errors, onClear }: { errors: string[]; onClear: () => void }) {
  const [open, setOpen] = useState(false);
  const count = `${errors.length} ${errors.length === 1 ? "error" : "errors"}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="ghost"
            className="prototype-error-button"
            title={errors.at(-1)}
          />
        }
      >
        <TriangleAlert aria-hidden="true" /> {count}
      </PopoverTrigger>
      <PopoverContent align="start" className="prototype-error-list" aria-label="Prototype errors">
        <div className="prototype-error-log" role="log" aria-label="Prototype errors">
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
      </PopoverContent>
    </Popover>
  );
}

function viewportStyleFor(
  size: readonly [number, number] | undefined,
  zoom: number,
): CSSProperties | undefined {
  if (size) return { width: size[0], height: size[1] };
  if (zoom >= 1 - 1e-6) return undefined;
  const inv = 100 / zoom;
  const offset = (100 - inv) / 2;
  return {
    position: "absolute",
    left: `${offset}%`,
    top: `${offset}%`,
    width: `${inv}%`,
    height: `${inv}%`,
  };
}

/**
 * A UI prototype running live in a sandboxed frame with an opaque origin. Content changes and
 * Reload rebuild the document, so the prototype's own state starts over.
 */
export function PrototypeEditor({
  content,
  tools,
  viewTools,
  onOpenToolbar,
  active,
  camera,
  onCamera,
  onFlush,
}: CardEditorProps) {
  const parts = useMemo(() => prototypeParts(content), [content]);
  const [viewport, setViewport] = useState(parts.meta.viewport);
  const [fitUnlocked, setFitUnlocked] = useState(false);
  const controller = useCanvasSurfaceController();
  const initialViewport = useMemo(
    () =>
      parts.meta.viewport === "fit" && Math.abs(camera.zoom - 1) < 1e-6
        ? { x: 0, y: 0, zoom: 1 }
        : cameraToViewport(camera),
    [],
  );
  const cameraRef = useRef<CanvasCamera>(viewportToCamera(initialViewport));
  const [zoomPercent, setZoomPercent] = useState(() => Math.round(initialViewport.zoom * 100));
  const [resting, setResting] = useState(true);
  const cameraTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const onCameraRef = useRef(onCamera);
  onCameraRef.current = onCamera;

  const flushCamera = useRef(() => {
    if (cameraTimer.current) {
      clearTimeout(cameraTimer.current);
      cameraTimer.current = undefined;
      onCameraRef.current(cameraRef.current);
    }
  });
  useEffect(() => onFlush(() => flushCamera.current()), [onFlush]);
  useEffect(() => () => flushCamera.current(), []);

  useEffect(() => {
    setViewport(parts.meta.viewport);
    setFitUnlocked(false);
  }, [parts.meta.viewport]);

  const [reloads, setReloads] = useState(0);
  const [screen, setScreen] = useState<string>();
  const shownScreen = useRef<string>(undefined);
  const frame = useRef<HTMLIFrameElement>(null);
  const show = (name: string) => {
    shownScreen.current = name;
    setScreen(name);
  };
  const reports = useFrameReports(frame, show, () => controller.bridge.release(), onOpenToolbar);
  useCameraBridge(frame, controller, active, () => setFitUnlocked(false));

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
  useEffect(() => {
    reports.restart();
    controller.bridge.release();
  }, [frameKey, controller]);
  useEffect(() => {
    if (!active) controller.bridge.release();
  }, [active, controller]);

  const current = startScreen(parts, screen);
  const { size } = VIEWPORTS[viewport];
  const mountedViewport = useRef(false);
  useLayoutEffect(() => {
    if (!mountedViewport.current) {
      mountedViewport.current = true;
      return;
    }
    controller.rest({ reason: "rest" });
  }, [viewport, controller]);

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

  const viewControls = (
    <CanvasViewControls
      separated={viewTools !== undefined}
      zoom={zoomPercent / 100}
      minZoom={MIN_ZOOM}
      maxZoom={MAX_ZOOM}
      fitTitle="Fit viewport"
      resetDisabled={size ? resting : !fitUnlocked}
      onZoom={(direction) => controller.zoomStep(direction, { reason: "trigger-press" })}
      onResetZoom={() => {
        setFitUnlocked(false);
        setResting(true);
        controller.resetZoom({ reason: "reset" });
      }}
      onFit={() => {
        setFitUnlocked(false);
        setResting(true);
        controller.rest({ reason: "fit" });
      }}
    />
  );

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
                setFitUnlocked(false);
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
            {/* Mounted only while there are errors, so each new batch starts closed. */}
            {reports.errors.length > 0 && (
              <ErrorIndicator errors={reports.errors} onClear={reports.clear} />
            )}
          </div>,
          tools,
        )}
      {viewTools !== undefined ? viewTools && createPortal(viewControls, viewTools) : null}
      <CanvasSurface
        className={`prototype-stage${size ? " prototype-stage-framed" : ""}`}
        aria-label="Prototype stage"
        data-viewport={viewport}
        controller={controller}
        defaultViewport={initialViewport}
        active={active}
        plainWheel={size ? "pan" : "passthrough"}
        locked={viewport === "fit" && !fitUnlocked}
        onUnlock={() => setFitUnlocked(true)}
        rest={() => (size ? { left: 0, top: 0, right: size[0], bottom: size[1] } : "identity")}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        zoomSteps={ZOOM_STEPS}
        onViewportChange={(nextViewport, details) => {
          const nextCamera = viewportToCamera(nextViewport);
          cameraRef.current = nextCamera;
          const nextPercent = Math.round(nextViewport.zoom * 100);
          setZoomPercent((prev) => (prev === nextPercent ? prev : nextPercent));
          if (details.reason === "rest") {
            setFitUnlocked(false);
            setResting(true);
          } else if (
            viewport === "fit" &&
            details.reason !== "drag" &&
            details.reason !== "bridge" &&
            Math.abs(nextViewport.zoom - 1) < 0.005
          ) {
            // Returning to 100% in Fit re-engages full-bleed responsive rest.
            setFitUnlocked(false);
            setResting(true);
            queueMicrotask(() => controller.rest({ reason: "rest" }));
          } else {
            setResting(false);
          }
          const continuous =
            details.reason === "wheel" ||
            details.reason === "drag" ||
            details.reason === "pinch" ||
            details.reason === "bridge";
          if (!continuous) {
            if (cameraTimer.current) {
              clearTimeout(cameraTimer.current);
              cameraTimer.current = undefined;
            }
            onCameraRef.current(nextCamera);
            return;
          }
          clearTimeout(cameraTimer.current);
          cameraTimer.current = setTimeout(() => {
            cameraTimer.current = undefined;
            onCameraRef.current(cameraRef.current);
          }, 150);
        }}
      >
        {() => {
          const liveZoom = cameraRef.current.zoom;
          return (
            <>
              <CanvasSurfaceGrid className="prototype-grid" />
              <CanvasSurfaceWorld className="prototype-world">
                <div className="prototype-viewport" style={viewportStyleFor(size, liveZoom)}>
                  <iframe
                    key={frameKey}
                    ref={frame}
                    className="prototype-frame"
                    title="Prototype"
                    sandbox={PROTOTYPE_SANDBOX}
                    {...{ csp: PROTOTYPE_FRAME_POLICY }}
                    srcDoc={srcDoc}
                    style={size ? { width: size[0], height: size[1] } : undefined}
                    onBlur={() => controller.bridge.release()}
                  />
                </div>
              </CanvasSurfaceWorld>
              <CanvasSurfaceShield className="prototype-shield" />
              {!Object.keys(content).length && (
                <p className="prototype-empty content-notice" role="status">
                  This prototype has no screens yet.
                </p>
              )}
            </>
          );
        }}
      </CanvasSurface>
      {viewTools === undefined && viewControls}
    </div>
  );
}
