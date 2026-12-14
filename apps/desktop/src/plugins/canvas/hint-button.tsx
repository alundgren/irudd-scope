import type * as React from "react";
import { Button, type ButtonProps } from "../../renderer/components/ui/button.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from "../../renderer/components/ui/tooltip.tsx";

type HintButtonProps = Pick<ButtonProps, "size" | "variant" | "className" | "disabled"> & {
  /** What the button does, shown on hover. It is also the button's name unless `label` is. */
  hint: string;
  /** A fuller name for screen readers, such as "Undo Edit page" where the hint says "Undo". */
  label?: string;
  shortcut?: string;
  side?: React.ComponentProps<typeof TooltipContent>["side"];
  onClick: () => void;
  children: React.ReactNode;
};

/**
 * An icon button named by its hint. The hint shows after the same wait as every other hint,
 * which the browser's own `title` text does not.
 */
export function HintButton({
  hint,
  label,
  shortcut,
  side = "bottom",
  size,
  variant,
  className,
  disabled,
  onClick,
  children,
}: HintButtonProps) {
  const button = <Button size={size} variant={variant} className={className} />;
  // A button the browser has switched off gets no pointer events, so it can show no hint.
  if (disabled)
    return (
      <Button
        onClick={onClick}
        size={size}
        variant={variant}
        className={className}
        aria-label={label ?? hint}
        disabled
      >
        {children}
      </Button>
    );
  return (
    <Tooltip type={label ? "description" : "label"} shortcut={shortcut}>
      <TooltipTrigger render={button} aria-label={label} onClick={onClick}>
        {children}
      </TooltipTrigger>
      <TooltipContent side={side}>
        {hint}
        {shortcut && <TooltipShortcut />}
      </TooltipContent>
    </Tooltip>
  );
}
