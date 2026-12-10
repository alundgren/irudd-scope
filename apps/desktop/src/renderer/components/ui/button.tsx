import { Button as ButtonPrimitive, type ButtonState } from "@ui-sdk/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import type * as React from "react";

const buttonVariants = cva("fm-btn", {
  variants: {
    variant: {
      default: "",
      primary: "fm-btn--primary",
      secondary: "",
      outline: "fm-btn--quiet",
      ghost: "fm-btn--flush",
      destructive: "fm-btn--danger",
      stop: "fm-btn--stop",
      link: "fm-btn--link",
    },
    size: {
      default: "",
      xs: "fm-btn--small",
      sm: "fm-btn--tool",
      lg: "",
      icon: "fm-btn--icon",
      "icon-xs": "fm-btn--icon fm-btn--small",
      "icon-sm": "fm-btn--icon fm-btn--tool",
      "icon-lg": "fm-btn--icon",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
  },
});

type ButtonProps = React.ComponentProps<typeof ButtonPrimitive> &
  VariantProps<typeof buttonVariants>;

function Button({ className, variant = "default", size = "default", ...props }: ButtonProps) {
  const base = buttonVariants({ variant, size });
  const mergedClassName =
    typeof className === "function"
      ? (state: ButtonState) => cn(base, className(state))
      : cn(base, className);
  return <ButtonPrimitive className={mergedClassName} {...props} />;
}

export { Button, buttonVariants, type ButtonProps };
