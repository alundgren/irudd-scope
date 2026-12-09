"use client";

import { createParts } from "@ui-sdk/react/primitive";
import { floatingWindow } from "./floating-window.ts";

const {
  Root: FloatingWindow,
  Titlebar: FloatingWindowTitlebar,
  MoveHandle: FloatingWindowMoveHandle,
  ResizeHandle: FloatingWindowResizeHandle,
  Content: FloatingWindowContent,
  Shield: FloatingWindowShield,
  MaximizeTrigger: FloatingWindowMaximizeTrigger,
} = createParts(floatingWindow, {
  root: "div",
  titlebar: "div",
  "move-handle": "button",
  "resize-handle": "button",
  content: "div",
  shield: "div",
  "maximize-trigger": "button",
});

export {
  FloatingWindow,
  FloatingWindowContent,
  FloatingWindowMaximizeTrigger,
  FloatingWindowMoveHandle,
  FloatingWindowResizeHandle,
  FloatingWindowShield,
  FloatingWindowTitlebar,
};

export type {
  FloatingBounds,
  FloatingBox,
  FloatingBoxChangeReason,
  FloatingMaximizedChangeReason,
  FloatingMeasurement,
  FloatingRect,
  FloatingResizeEdge,
  FloatingSize,
  FloatingSizing,
  FloatingWindowOptions,
  FloatingWindowState,
} from "./floating-window.ts";
