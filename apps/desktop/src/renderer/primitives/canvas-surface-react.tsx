"use client";

import { useRef } from "react";
import { createParts } from "@ui-sdk/react/primitive";
import {
  canvasSurface,
  createCanvasSurfaceController,
  type CanvasSurfaceController,
} from "./canvas-surface.ts";

const {
  Root: CanvasSurface,
  Grid: CanvasSurfaceGrid,
  World: CanvasSurfaceWorld,
  Shield: CanvasSurfaceShield,
  ZoomIn: CanvasSurfaceZoomIn,
  ZoomOut: CanvasSurfaceZoomOut,
  ZoomLevel: CanvasSurfaceZoomLevel,
  Fit: CanvasSurfaceFit,
} = createParts(canvasSurface, {
  root: "div",
  grid: "div",
  world: "div",
  shield: "div",
  "zoom-in": "button",
  "zoom-out": "button",
  "zoom-level": "button",
  fit: "button",
});

function useCanvasSurfaceController(): CanvasSurfaceController {
  const ref = useRef<CanvasSurfaceController | null>(null);
  if (ref.current === null) ref.current = createCanvasSurfaceController();
  return ref.current;
}

export {
  CanvasSurface,
  CanvasSurfaceFit,
  CanvasSurfaceGrid,
  CanvasSurfaceShield,
  CanvasSurfaceWorld,
  CanvasSurfaceZoomIn,
  CanvasSurfaceZoomLevel,
  CanvasSurfaceZoomOut,
  createCanvasSurfaceController,
  useCanvasSurfaceController,
};

export {
  boundsOf,
  boundsToRect,
  cameraToViewport,
  DEFAULT_ZOOM_FACTOR,
  FIT_PADDING,
  MAX_ZOOM,
  MIN_ZOOM,
  viewportToCamera,
} from "./canvas-surface.ts";

export type {
  Bounds,
  CanvasCamera,
  CanvasPlainWheel,
  CanvasRestTarget,
  CanvasSize,
  CanvasSurfaceApi,
  CanvasSurfaceBridge,
  CanvasSurfaceChangeDetails,
  CanvasSurfaceController,
  CanvasSurfaceOptions,
  CanvasSurfaceReason,
  CanvasSurfaceState,
} from "./canvas-surface.ts";
