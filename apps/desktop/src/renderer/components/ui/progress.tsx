import {
  Progress as ProgressPrimitive,
  ProgressIndicator as ProgressIndicatorPrimitive,
  ProgressLabel,
  ProgressTrack as ProgressTrackPrimitive,
  ProgressValue,
  type ProgressState,
} from "@ui-sdk/react/progress";
import { cn } from "cn";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

function ProgressTrack({
  className,
  ...props
}: React.ComponentProps<typeof ProgressTrackPrimitive>) {
  return (
    <ProgressTrackPrimitive
      className={mergeClass<ProgressState>("fm-progress-track", className)}
      {...props}
    />
  );
}

function ProgressIndicator({
  className,
  ...props
}: React.ComponentProps<typeof ProgressIndicatorPrimitive>) {
  return (
    <ProgressIndicatorPrimitive
      className={mergeClass<ProgressState>("fm-progress-indicator", className)}
      {...props}
    />
  );
}

// Determinate progress only; unknown-length work uses Working (.fm-gears).
type ProgressProps = Omit<React.ComponentProps<typeof ProgressPrimitive>, "value"> & {
  value: number;
};

function Progress({ className, children, value, ...props }: ProgressProps) {
  return (
    <ProgressPrimitive
      value={value}
      className={mergeClass<ProgressState>("fm-progress", className)}
      {...props}
    >
      {children ?? (
        <ProgressTrack>
          <ProgressIndicator />
        </ProgressTrack>
      )}
    </ProgressPrimitive>
  );
}

export { Progress, ProgressIndicator, ProgressLabel, ProgressTrack, ProgressValue };
