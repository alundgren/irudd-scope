import { lazy } from "react";
import type { TabPlugin } from "../api.ts";

const SketchpadView = lazy(() =>
  import("./view.tsx").then((module) => ({ default: module.SketchpadView })),
);

export const sketchpadPlugin: TabPlugin = {
  type: "sketchpad",
  View: ({ context, viewing, active }) => (
    <SketchpadView context={context} viewing={viewing} active={active} />
  ),
};
