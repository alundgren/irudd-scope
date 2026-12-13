import { Schema } from "effect";
import { Camera, CANVAS_TAB_TYPE, CanvasId } from "../../canvas-records/contract.ts";

export * from "../../canvas-records/contract.ts";

export const CanvasTabState = Schema.Struct({
  version: Schema.Literal(1),
  data: Schema.Struct({
    camera: Schema.optionalKey(Camera),
    /** The card whose editor fills the tab. */
    open: Schema.optionalKey(CanvasId),
    /** Each card editor's own pan and zoom. */
    cameras: Schema.optionalKey(Schema.Record(CanvasId, Camera)),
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
