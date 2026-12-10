import {
  Field as FieldPrimitive,
  FieldControl,
  FieldDescription as FieldDescriptionPrimitive,
  FieldError as FieldErrorPrimitive,
  FieldGroup,
  FieldLabel as FieldLabelPrimitive,
  FieldLegend,
  FieldSet,
  useFieldControl,
  type FieldDescriptionState,
  type FieldErrorState,
  type FieldState,
} from "@ui-sdk/react/field";
import { cn } from "cn";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

function Field({ className, ...props }: React.ComponentProps<typeof FieldPrimitive>) {
  return <FieldPrimitive className={mergeClass<FieldState>("fm-field", className)} {...props} />;
}

function FieldLabel({ className, ...props }: React.ComponentProps<typeof FieldLabelPrimitive>) {
  return (
    <FieldLabelPrimitive
      className={mergeClass<FieldState>("fm-field-label", className)}
      {...props}
    />
  );
}

function FieldDescription({
  className,
  ...props
}: React.ComponentProps<typeof FieldDescriptionPrimitive>) {
  return (
    <FieldDescriptionPrimitive
      className={mergeClass<FieldDescriptionState>("fm-detail", className)}
      {...props}
    />
  );
}

function FieldError({ className, ...props }: React.ComponentProps<typeof FieldErrorPrimitive>) {
  return (
    <FieldErrorPrimitive
      className={mergeClass<FieldErrorState>("fm-field-error", className)}
      {...props}
    />
  );
}

export {
  Field,
  FieldControl,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  useFieldControl,
};
