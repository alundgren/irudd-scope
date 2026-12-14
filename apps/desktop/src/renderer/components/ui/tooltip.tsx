import {
  Tooltip as TooltipPrimitive,
  TooltipContent as TooltipContentPrimitive,
  TooltipShortcut,
  TooltipTrigger,
  type TooltipContentState,
  type TooltipProps,
} from "@ui-sdk/react/tooltip";
import { cn } from "cn";
import type * as React from "react";

/** How long the pointer rests on a control before its hint shows, the same everywhere. */
const TOOLTIP_DELAY_MS = 400;

function Tooltip({ delay = TOOLTIP_DELAY_MS, ...props }: TooltipProps) {
  return <TooltipPrimitive delay={delay} {...props} />;
}

function TooltipContent<Payload = unknown>({
  className,
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof TooltipContentPrimitive<Payload>>) {
  const merged =
    typeof className === "function"
      ? (state: TooltipContentState<Payload>) => cn("fm-tooltip", className(state))
      : cn("fm-tooltip", className);
  return <TooltipContentPrimitive<Payload> sideOffset={sideOffset} className={merged} {...props} />;
}

export { Tooltip, TooltipContent, TooltipShortcut, TooltipTrigger, type TooltipProps };
