import { Textarea as TextareaPrimitive, type TextareaState } from "@ui-sdk/react/textarea";
import { cn } from "cn";
import type * as React from "react";

type TextareaProps = React.ComponentProps<typeof TextareaPrimitive>;

function Textarea({ className, ...props }: TextareaProps) {
  const mergedClassName =
    typeof className === "function"
      ? (state: TextareaState) => cn("fm-textarea", className(state))
      : cn("fm-textarea", className);
  return <TextareaPrimitive className={mergedClassName} {...props} />;
}

export { Textarea, type TextareaProps };
