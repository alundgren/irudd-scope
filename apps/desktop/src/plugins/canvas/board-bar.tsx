import { LayoutGrid, Maximize, ZoomIn, ZoomOut } from "lucide-react";
import { Button } from "../../renderer/components/ui/button.tsx";
import { MAX_ZOOM, MIN_ZOOM } from "../../renderer/primitives/canvas-surface.ts";

/** Inline zoom, fit, and optional arrange controls inside the unified canvas dock. */
export function CanvasViewControls({
  zoom,
  minZoom = MIN_ZOOM,
  maxZoom = MAX_ZOOM,
  editable = false,
  fitTitle = "Fit",
  resetDisabled,
  separated = true,
  onZoom,
  onResetZoom,
  onFit,
  onArrange,
}: {
  zoom: number;
  minZoom?: number;
  maxZoom?: number;
  editable?: boolean;
  fitTitle?: string;
  resetDisabled?: boolean;
  separated?: boolean;
  onZoom: (direction: 1 | -1) => void;
  onResetZoom?: () => void;
  onFit: () => void;
  onArrange?: () => void;
}) {
  return (
    <>
      {separated && <span className="canvas-dock-sep" aria-hidden="true" />}
      <div className="canvas-view-controls" role="group" aria-label="View">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Zoom out"
          title="Zoom out · Ctrl+−"
          disabled={zoom <= minZoom + 0.005}
          onClick={() => onZoom(-1)}
        >
          <ZoomOut />
        </Button>
        {onResetZoom ? (
          <Button
            size="xs"
            variant="ghost"
            className="canvas-zoom"
            aria-label="Reset zoom"
            title="Reset zoom · Ctrl+0"
            disabled={resetDisabled}
            onClick={onResetZoom}
          >
            {Math.round(zoom * 100)}%
          </Button>
        ) : (
          <span className="canvas-zoom" aria-label="Zoom level">
            {Math.round(zoom * 100)}%
          </span>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Zoom in"
          title="Zoom in · Ctrl+="
          disabled={zoom >= maxZoom - 0.005}
          onClick={() => onZoom(1)}
        >
          <ZoomIn />
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label="Fit" title={fitTitle} onClick={onFit}>
          <Maximize />
        </Button>
        {editable && onArrange && (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Arrange"
            title="Arrange the selected cards, or all cards"
            onClick={onArrange}
          >
            <LayoutGrid />
          </Button>
        )}
      </div>
    </>
  );
}
