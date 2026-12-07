import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";

/**
 * Pushbuttons. `primary` is the yellow enamel cap: at most one per window or topmost
 * overlay. `default` and `secondary` are raised steel, `outline` is scribed, `ghost` is
 * flush until the pointer reaches it. `destructive` is red lettering on dark steel;
 * `stop` is the red enamel cap that confirms a deletion behind an interlock.
 */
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

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
