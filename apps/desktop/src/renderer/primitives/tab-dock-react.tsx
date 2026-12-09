"use client";

import { createParts } from "@ui-sdk/react/primitive";
import { tabDock } from "./tab-dock.ts";

const {
  Root: TabDock,
  Strip: TabDockStrip,
  Tab: TabDockTab,
  DrawerTrigger: TabDockDrawerTrigger,
  Drawer: TabDockDrawer,
  Row: TabDockRow,
  Trash: TabDockTrash,
} = createParts(tabDock, {
  root: "div",
  strip: "div",
  tab: "div",
  "drawer-trigger": "div",
  drawer: "div",
  row: "div",
  trash: "div",
});

export {
  TabDock,
  TabDockDrawer,
  TabDockDrawerTrigger,
  TabDockRow,
  TabDockStrip,
  TabDockTab,
  TabDockTrash,
};

export type {
  DropAxis,
  DropDragState,
  DropTarget,
  DropTargetsHitTest,
  DropTargetsOptions,
  DropZoneKind,
  TabDockChangeReason,
  TabDockCloseReason,
  TabDockMoveReason,
  TabDockOptions,
  TabDockState,
  TabDropEdge,
} from "./tab-dock.ts";
