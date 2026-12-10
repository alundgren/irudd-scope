import {
  Select as SelectPrimitive,
  SelectClear,
  SelectContent as SelectContentPrimitive,
  SelectEmpty,
  SelectGroup,
  SelectGroupLabel as SelectGroupLabelPrimitive,
  SelectInput,
  SelectItem as SelectItemPrimitive,
  SelectItemIndicator as SelectItemIndicatorPrimitive,
  SelectLabel,
  SelectList,
  SelectSeparator as SelectSeparatorPrimitive,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue,
  createSelectController,
  type ListData,
  type SelectContentState,
  type SelectItemState,
  type SelectProps,
  type SelectTriggerState,
} from "@ui-sdk/react/select";
import { cn } from "cn";
import { Check } from "lucide-react";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

function Select<T = string, Multiple extends boolean | undefined = false>(
  props: SelectProps<T, Multiple>,
) {
  return <SelectPrimitive<T, Multiple> {...props} />;
}

type SelectTriggerProps = React.ComponentProps<typeof SelectTriggerPrimitive> & {
  size?: "default" | "sm";
};

function SelectTrigger({ className, size = "default", children, ...props }: SelectTriggerProps) {
  const cap = <span className="fm-select-cap" aria-hidden="true" />;
  return (
    <SelectTriggerPrimitive
      className={mergeClass<SelectTriggerState>("fm-select", className)}
      data-size={size}
      {...props}
    >
      {typeof children === "function" ? (
        (state) => (
          <>
            {children(state)}
            {cap}
          </>
        )
      ) : (
        <>
          {children}
          {cap}
        </>
      )}
    </SelectTriggerPrimitive>
  );
}

function SelectContent({
  className,
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof SelectContentPrimitive>) {
  return (
    <SelectContentPrimitive
      sideOffset={sideOffset}
      className={mergeClass<SelectContentState>("fm-select-popup", className)}
      {...props}
    />
  );
}

function SelectItem<T = string>({
  className,
  children,
  ...props
}: React.ComponentProps<typeof SelectItemPrimitive<T>>) {
  const indicator = (
    <SelectItemIndicatorPrimitive className="fm-select-item-indicator">
      <Check aria-hidden="true" />
    </SelectItemIndicatorPrimitive>
  );
  return (
    <SelectItemPrimitive<T>
      className={mergeClass<SelectItemState>("fm-select-item", className)}
      {...props}
    >
      {typeof children === "function" ? (
        (state) => (
          <>
            <span>{children(state)}</span>
            {indicator}
          </>
        )
      ) : (
        <>
          <span>{children}</span>
          {indicator}
        </>
      )}
    </SelectItemPrimitive>
  );
}

function SelectItemIndicator({
  className,
  ...props
}: React.ComponentProps<typeof SelectItemIndicatorPrimitive>) {
  return (
    <SelectItemIndicatorPrimitive
      className={mergeClass("fm-select-item-indicator", className)}
      {...props}
    />
  );
}

function SelectGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof SelectGroupLabelPrimitive>) {
  return (
    <SelectGroupLabelPrimitive
      className={mergeClass("fm-select-group-label", className)}
      {...props}
    />
  );
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectSeparatorPrimitive>) {
  return (
    <SelectSeparatorPrimitive className={mergeClass("fm-select-separator", className)} {...props} />
  );
}

export {
  Select,
  SelectClear,
  SelectContent,
  SelectEmpty,
  SelectGroup,
  SelectGroupLabel,
  SelectInput,
  SelectItem,
  SelectItemIndicator,
  SelectLabel,
  SelectList,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  createSelectController,
  type ListData,
  type SelectProps,
  type SelectTriggerProps,
};
