import { Schema } from "effect";
import { Camera, CANVAS_TAB_TYPE, CanvasId } from "../../canvas-records/contract.ts";
import type { Tab } from "../../workspace/contract.ts";

export { CANVAS_TAB_TYPE };
export type CanvasTabUpdated = { tab: Tab; created: boolean };

export const NotebookViewState = Schema.Struct({
  openPage: Schema.optionalKey(CanvasId),
  collapsed: Schema.optionalKey(Schema.Array(CanvasId)),
  sidebarHidden: Schema.optionalKey(Schema.Boolean),
});
export type NotebookViewState = typeof NotebookViewState.Type;
export const CanvasTabState = Schema.Struct({
  version: Schema.Literal(1),
  data: Schema.Struct({
    camera: Schema.optionalKey(Camera),
    /** The card whose editor fills the tab. */
    open: Schema.optionalKey(CanvasId),
    /** Each card editor's own pan and zoom. */
    cameras: Schema.optionalKey(Schema.Record(CanvasId, Camera)),
    /** Per-notebook UI state (open page, collapsed branches, sidebar visibility); never enters undo. */
    notebooks: Schema.optionalKey(Schema.Record(CanvasId, NotebookViewState)),
  }),
});
export type CanvasTabState = typeof CanvasTabState.Type;
export const canvasTabContract = {
  type: CANVAS_TAB_TYPE,
  version: 1,
  state: CanvasTabState,
  permanentOnCreate: true as const,
};
export const canvasTabState = (): CanvasTabState => ({ version: 1, data: {} });
