import {
  Checkbox as CheckboxPrimitive,
  CheckboxGroup,
  CheckboxIndicator as CheckboxIndicatorPrimitive,
  createCheckboxController,
  createCheckboxGroupController,
  type CheckboxIndicatorState,
  type CheckboxState,
} from "@ui-sdk/react/checkbox";
import { cn } from "cn";
import { Check, Minus } from "lucide-react";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

function CheckboxIndicator({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CheckboxIndicatorPrimitive>) {
  return (
    <CheckboxIndicatorPrimitive
      className={mergeClass<CheckboxIndicatorState>("fm-checkbox-indicator", className)}
      {...props}
    >
      {children ??
        ((state) =>
          state.indeterminate ? <Minus aria-hidden="true" /> : <Check aria-hidden="true" />)}
    </CheckboxIndicatorPrimitive>
  );
}

function Checkbox({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CheckboxPrimitive>) {
  return (
    <CheckboxPrimitive className={mergeClass<CheckboxState>("fm-checkbox", className)} {...props}>
      {children ?? <CheckboxIndicator />}
    </CheckboxPrimitive>
  );
}

export {
  Checkbox,
  CheckboxGroup,
  CheckboxIndicator,
  createCheckboxController,
  createCheckboxGroupController,
};
