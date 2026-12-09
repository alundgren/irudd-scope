import {
  SegmentedControl as SegmentedControlPrimitive,
  SegmentedControlItem as SegmentedControlItemPrimitive,
  createSegmentedControlController,
  type SegmentedControlItemState,
  type SegmentedControlState,
} from "@ui-sdk/react/segmented-control";
import { cn } from "cn";
import * as React from "react";

type SegmentedVariant = "seg" | "choice";
const VariantContext = React.createContext<SegmentedVariant>("seg");

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

type SegmentedControlProps<T extends string = string> = React.ComponentProps<
  typeof SegmentedControlPrimitive<T>
> & {
  variant?: SegmentedVariant;
};

function SegmentedControl<T extends string = string>({
  variant = "seg",
  className,
  ...props
}: SegmentedControlProps<T>) {
  return (
    <VariantContext.Provider value={variant}>
      <SegmentedControlPrimitive<T>
        className={mergeClass<SegmentedControlState>(
          variant === "choice" ? "fm-choice" : "fm-seg",
          className,
        )}
        {...props}
      />
    </VariantContext.Provider>
  );
}

function SegmentedControlItem({
  className,
  ...props
}: React.ComponentProps<typeof SegmentedControlItemPrimitive>) {
  const variant = React.useContext(VariantContext);
  const base = variant === "choice" ? "" : "fm-btn fm-btn--flush fm-seg-item";
  return (
    <SegmentedControlItemPrimitive
      className={mergeClass<SegmentedControlItemState>(base, className)}
      {...props}
    />
  );
}

export {
  SegmentedControl,
  SegmentedControlItem,
  createSegmentedControlController,
  type SegmentedControlProps,
};
