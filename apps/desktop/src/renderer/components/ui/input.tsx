import {
  Input as InputPrimitive,
  InputClear,
  InputGroup,
  createInputController,
  type InputState,
} from "@ui-sdk/react/input";
import { cn } from "cn";
import type * as React from "react";

type InputProps = React.ComponentProps<typeof InputPrimitive>;

function Input({ className, ...props }: InputProps) {
  const mergedClassName =
    typeof className === "function"
      ? (state: InputState) => cn("fm-input", className(state))
      : cn("fm-input", className);
  return <InputPrimitive className={mergedClassName} {...props} />;
}

export { Input, InputClear, InputGroup, createInputController, type InputProps };
