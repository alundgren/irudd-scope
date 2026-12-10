"use client";

import { useRef } from "react";
import { createParts } from "@ui-sdk/react/primitive";
import {
  createVirtualTreeController,
  virtualTree,
  type VirtualTreeController,
} from "./virtual-tree.ts";

const {
  Root: VirtualTree,
  Viewport: VirtualTreeViewport,
  Spacer: VirtualTreeSpacer,
  Item: VirtualTreeItem,
} = createParts(virtualTree, {
  root: "div",
  viewport: "div",
  spacer: "div",
  item: "div",
});

function useVirtualTreeController(): VirtualTreeController {
  const ref = useRef<VirtualTreeController | null>(null);
  if (ref.current === null) ref.current = createVirtualTreeController();
  return ref.current;
}

export {
  VirtualTree,
  VirtualTreeItem,
  VirtualTreeSpacer,
  VirtualTreeViewport,
  createVirtualTreeController,
  useVirtualTreeController,
};

export {
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_SSR_COUNT,
  VIRTUAL_TREE_ROOT,
  createVirtualTree,
  isRowExpanded,
  isRowSkipped,
  virtualTree,
} from "./virtual-tree.ts";

export type {
  CreateVirtualTreeConfig,
  VirtualTreeApi,
  VirtualTreeChangeDetails,
  VirtualTreeController,
  VirtualTreeDropTarget,
  VirtualTreeItemProps,
  VirtualTreeItemState,
  VirtualTreeOptions,
  VirtualTreeReason,
  VirtualTreeRevealOptions,
  VirtualTreeRow,
  VirtualTreeState,
  VirtualTreeViewportState,
} from "./virtual-tree.ts";
