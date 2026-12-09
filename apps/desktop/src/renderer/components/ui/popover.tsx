import {
  Popover as PopoverPrimitive,
  PopoverArrow,
  PopoverClose,
  PopoverContent as PopoverContentPrimitive,
  PopoverDescription as PopoverDescriptionPrimitive,
  PopoverShortcut,
  PopoverTitle as PopoverTitlePrimitive,
  PopoverTrigger,
  createPopoverController,
  type PopoverContentState,
  type PopoverProps,
} from "@ui-sdk/react/popover";
import { cn } from "cn";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

function Popover(props: PopoverProps) {
  return <PopoverPrimitive {...props} />;
}

function PopoverContent<Payload = unknown>({
  className,
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof PopoverContentPrimitive<Payload>>) {
  return (
    <PopoverContentPrimitive<Payload>
      sideOffset={sideOffset}
      className={mergeClass<PopoverContentState<Payload>>("fm-popover", className)}
      {...props}
    />
  );
}

function PopoverTitle({ className, ...props }: React.ComponentProps<typeof PopoverTitlePrimitive>) {
  return <PopoverTitlePrimitive className={mergeClass("fm-title", className)} {...props} />;
}

function PopoverDescription({
  className,
  ...props
}: React.ComponentProps<typeof PopoverDescriptionPrimitive>) {
  return <PopoverDescriptionPrimitive className={mergeClass("fm-detail", className)} {...props} />;
}

export {
  Popover,
  PopoverArrow,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverShortcut,
  PopoverTitle,
  PopoverTrigger,
  createPopoverController,
  type PopoverProps,
};
