import {
  Command as CommandPrimitive,
  CommandEmpty as CommandEmptyPrimitive,
  CommandGroup,
  CommandGroupLabel as CommandGroupLabelPrimitive,
  CommandInput as CommandInputPrimitive,
  CommandItem as CommandItemPrimitive,
  CommandItemIcon,
  CommandItemText,
  CommandList as CommandListPrimitive,
  CommandPage,
  CommandSeparator as CommandSeparatorPrimitive,
  CommandShortcut as CommandShortcutPrimitive,
  CommandStatus,
  createCommandController,
  type CommandEmptyState,
  type CommandInputState,
  type CommandItemState,
  type CommandListState,
  type CommandProps,
  type CommandShortcutState,
  type CommandState,
} from "@ui-sdk/react/command";
import { cn } from "cn";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

function Command({ className, ...props }: CommandProps) {
  return (
    <CommandPrimitive className={mergeClass<CommandState>("fm-command", className)} {...props} />
  );
}

function CommandInput({ className, ...props }: React.ComponentProps<typeof CommandInputPrimitive>) {
  return (
    <CommandInputPrimitive
      className={mergeClass<CommandInputState>("fm-input", className)}
      {...props}
    />
  );
}

function CommandList({ className, ...props }: React.ComponentProps<typeof CommandListPrimitive>) {
  return (
    <CommandListPrimitive
      className={mergeClass<CommandListState>("fm-command-list", className)}
      {...props}
    />
  );
}

function CommandItem({ className, ...props }: React.ComponentProps<typeof CommandItemPrimitive>) {
  return (
    <CommandItemPrimitive
      className={mergeClass<CommandItemState>("fm-command-item", className)}
      {...props}
    />
  );
}

function CommandGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof CommandGroupLabelPrimitive>) {
  return (
    <CommandGroupLabelPrimitive
      className={mergeClass("fm-command-group-label", className)}
      {...props}
    />
  );
}

function CommandSeparator({
  className,
  ...props
}: React.ComponentProps<typeof CommandSeparatorPrimitive>) {
  return (
    <CommandSeparatorPrimitive
      className={mergeClass("fm-command-separator", className)}
      {...props}
    />
  );
}

function CommandEmpty({ className, ...props }: React.ComponentProps<typeof CommandEmptyPrimitive>) {
  return (
    <CommandEmptyPrimitive
      className={mergeClass<CommandEmptyState>("fm-command-empty", className)}
      {...props}
    />
  );
}

function CommandShortcut({
  className,
  ...props
}: React.ComponentProps<typeof CommandShortcutPrimitive>) {
  return (
    <CommandShortcutPrimitive
      className={mergeClass<CommandShortcutState>("fm-command-shortcut", className)}
      {...props}
    />
  );
}

export {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemIcon,
  CommandItemText,
  CommandList,
  CommandPage,
  CommandSeparator,
  CommandShortcut,
  CommandStatus,
  createCommandController,
  type CommandProps,
};
