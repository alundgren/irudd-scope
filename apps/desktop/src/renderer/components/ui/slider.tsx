import {
  Slider as SliderPrimitive,
  SliderControl as SliderControlPrimitive,
  SliderIndicator as SliderIndicatorPrimitive,
  SliderThumb as SliderThumbPrimitive,
  SliderTrack as SliderTrackPrimitive,
  SliderValue as SliderValuePrimitive,
  createSliderController,
  type SliderState,
  type SliderThumbState,
  type SliderValueState,
} from "@ui-sdk/react/slider";
import { cn } from "cn";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

function Slider<Value extends number | number[] = number | number[]>({
  className,
  thumbAlignment = "edge",
  ...props
}: React.ComponentProps<typeof SliderPrimitive<Value>>) {
  return (
    <SliderPrimitive<Value>
      className={mergeClass<SliderState>("fm-slider", className)}
      thumbAlignment={thumbAlignment}
      {...props}
    />
  );
}

function SliderControl({
  className,
  ...props
}: React.ComponentProps<typeof SliderControlPrimitive>) {
  return (
    <SliderControlPrimitive
      className={mergeClass<SliderState>("fm-slider-control", className)}
      {...props}
    />
  );
}

function SliderTrack({ className, ...props }: React.ComponentProps<typeof SliderTrackPrimitive>) {
  return (
    <SliderTrackPrimitive
      className={mergeClass<SliderState>("fm-slider-track", className)}
      {...props}
    />
  );
}

function SliderIndicator({
  className,
  ...props
}: React.ComponentProps<typeof SliderIndicatorPrimitive>) {
  return (
    <SliderIndicatorPrimitive
      className={mergeClass<SliderState>("fm-slider-indicator", className)}
      {...props}
    />
  );
}

function SliderThumb({ className, ...props }: React.ComponentProps<typeof SliderThumbPrimitive>) {
  return (
    <SliderThumbPrimitive
      className={mergeClass<SliderThumbState>("fm-slider-thumb", className)}
      {...props}
    />
  );
}

function SliderValue({ className, ...props }: React.ComponentProps<typeof SliderValuePrimitive>) {
  return (
    <SliderValuePrimitive
      className={mergeClass<SliderValueState>("fm-slider-value", className)}
      {...props}
    />
  );
}

export {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
  SliderValue,
  createSliderController,
};
