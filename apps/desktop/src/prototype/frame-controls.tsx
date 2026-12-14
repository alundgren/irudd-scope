import { useEffect, useRef, useState, type RefObject } from "react";
import { TriangleAlert, X } from "lucide-react";
import { Button } from "../renderer/components/ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../renderer/components/ui/popover.tsx";
import type { CardContent } from "../canvas-records/contract.ts";
import type { PrototypeViewport } from "./contract.ts";
import { PROTOTYPE_VIEWPORT_SIZES } from "./frame.ts";
import "./style.css";

const ERROR_LIMIT = 50;

const contentIds = new WeakMap<CardContent, number>();
let nextContentId = 0;

export function contentKey(content: CardContent): number {
  let id = contentIds.get(content);
  if (id === undefined) {
    id = ++nextContentId;
    contentIds.set(content, id);
  }
  return id;
}

export const VIEWPORTS: Record<
  PrototypeViewport,
  { label: string; size?: readonly [number, number] }
> = {
  fit: { label: "Fit" },
  desktop: { label: "Desktop 1280×800", size: PROTOTYPE_VIEWPORT_SIZES.desktop },
  mobile: { label: "Mobile 390×844", size: PROTOTYPE_VIEWPORT_SIZES.mobile },
};

export const VIEWPORT_ITEMS: { value: PrototypeViewport; label: string }[] = [
  { value: "fit", label: VIEWPORTS.fit.label },
  { value: "desktop", label: VIEWPORTS.desktop.label },
  { value: "mobile", label: VIEWPORTS.mobile.label },
];

export type FrameMessage = {
  type?: unknown;
  channel?: unknown;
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

function handleFrameReport(
  data: FrameMessage,
  ready: RefObject<boolean>,
  callbacks: { onScreen: (name: string) => void; onReady?: () => void; onError?: () => void },
  setErrors: React.Dispatch<React.SetStateAction<string[]>>,
) {
  if (data.type === "prototype:ready") {
    ready.current = true;
    callbacks.onReady?.();
  } else if (data.type === "prototype:navigate" && typeof data.screen === "string") {
    callbacks.onScreen(data.screen);
  } else if (data.type === "prototype:error") {
    setErrors((errors) => [...errors, String(data.message)].slice(-ERROR_LIMIT));
    callbacks.onError?.();
  }
}

/**
 * Follows what the prototype or app runtime reports: whether it listens for commands yet, the
 * screen it shows, and its uncaught errors. Messages without the current mount's `channel` nonce
 * are ignored.
 */
export function useFrameReports(
  frame: RefObject<HTMLIFrameElement | null>,
  channel: string,
  onScreen: (name: string) => void,
  onReady?: () => void,
  onError?: () => void,
) {
  const [errors, setErrors] = useState<string[]>([]);
  const ready = useRef(false);
  const current = useRef({ channel, onScreen, onReady, onError });
  current.current = { channel, onScreen, onReady, onError };
  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = (event.data ?? {}) as FrameMessage;
      if (data.channel !== current.current.channel) return;
      handleFrameReport(data, ready, current.current, setErrors);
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

export function ErrorIndicator({
  errors,
  onClear,
  label = "Prototype errors",
}: {
  errors: string[];
  onClear: () => void;
  label?: string;
}) {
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
      <PopoverContent align="start" className="prototype-error-list" aria-label={label}>
        <div className="prototype-error-log" role="log" aria-label={label}>
          <ol>
            {errors.map((error, index) => (
              <li key={index}>{error}</li>
            ))}
          </ol>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`Clear ${label.toLowerCase()}`}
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
