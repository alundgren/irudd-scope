"use client";

import { createParts } from "@ui-sdk/react/primitive";
import { canvasItems } from "./canvas-items.ts";

const {
  Root: CanvasItems,
  Item: CanvasItemsItem,
  Handle: CanvasItemsHandle,
  Guide: CanvasItemsGuide,
  TitleInput: CanvasItemsTitleInput,
} = createParts(canvasItems, {
  root: "div",
  item: "div",
  handle: "button",
  guide: "div",
  "title-input": "input",
});

export { CanvasItems, CanvasItemsGuide, CanvasItemsHandle, CanvasItemsItem, CanvasItemsTitleInput };

export { changedCanvasFields } from "./canvas-items.ts";
export type {
  CanvasCommitDetails,
  CanvasCommitKind,
  CanvasFrame,
  CanvasFrameChangeReason,
  CanvasFramePatch,
  CanvasItemsDraft,
  CanvasItemsOptions,
  CanvasItemsState,
  CanvasResizeEdge,
  CanvasSelectionReason,
  CanvasSnapMove,
  CanvasSnapResize,
} from "./canvas-items.ts";
