import {
  Collapsible,
  CollapsiblePanel as CollapsiblePanelPrimitive,
  CollapsibleTrigger,
  createCollapsibleController,
  type CollapsiblePanelState,
} from "@ui-sdk/react/collapsible";
import { cn } from "cn";
import type * as React from "react";

function CollapsiblePanel({
  className,
  ...props
}: React.ComponentProps<typeof CollapsiblePanelPrimitive>) {
  const mergedClassName =
    typeof className === "function"
      ? (state: CollapsiblePanelState) => cn("fm-collapsible-panel", className(state))
      : cn("fm-collapsible-panel", className);
  return <CollapsiblePanelPrimitive className={mergedClassName} {...props} />;
}

export { Collapsible, CollapsiblePanel, CollapsibleTrigger, createCollapsibleController };
