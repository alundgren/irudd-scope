import {
  Menu as MenuPrimitive,
  MenuCheckboxItem as MenuCheckboxItemPrimitive,
  MenuContent as MenuContentPrimitive,
  MenuContextTrigger,
  MenuGroup,
  MenuGroupLabel as MenuGroupLabelPrimitive,
  MenuItem as MenuItemPrimitive,
  MenuItemIcon,
  MenuItemIndicator as MenuItemIndicatorPrimitive,
  MenuRadioGroup,
  MenuRadioItem as MenuRadioItemPrimitive,
  MenuSeparator as MenuSeparatorPrimitive,
  MenuShortcut as MenuShortcutPrimitive,
  MenuSub,
  MenuSubContent as MenuSubContentPrimitive,
  MenuSubTrigger as MenuSubTriggerPrimitive,
  MenuTrigger,
  createMenuController,
  type MenuCheckboxItemState,
  type MenuContentState,
  type MenuItemState,
  type MenuProps,
  type MenuRadioItemState,
  type MenuTriggerState,
} from "@ui-sdk/react/menu";
import { cn } from "cn";
import { Check, ChevronRight } from "lucide-react";
import type * as React from "react";

function mergeClass<S>(
  base: string,
  className: string | ((state: S) => string | undefined) | undefined,
): string | ((state: S) => string) {
  if (typeof className === "function") return (state) => cn(base, className(state));
  return cn(base, className);
}

function Menu(props: MenuProps) {
  return <MenuPrimitive {...props} />;
}

function MenuContent<Payload = unknown>({
  className,
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof MenuContentPrimitive<Payload>>) {
  return (
    <MenuContentPrimitive<Payload>
      sideOffset={sideOffset}
      className={mergeClass<MenuContentState<Payload>>("fm-menu", className)}
      {...props}
    />
  );
}

function MenuSubContent<Payload = unknown>({
  className,
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof MenuSubContentPrimitive<Payload>>) {
  return (
    <MenuSubContentPrimitive<Payload>
      sideOffset={sideOffset}
      className={mergeClass<MenuContentState<Payload>>("fm-menu", className)}
      {...props}
    />
  );
}

function MenuItem({ className, ...props }: React.ComponentProps<typeof MenuItemPrimitive>) {
  return (
    <MenuItemPrimitive
      className={mergeClass<MenuItemState>("fm-menu-item", className)}
      {...props}
    />
  );
}

function MenuCheckboxItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof MenuCheckboxItemPrimitive>) {
  const indicator = (
    <MenuItemIndicatorPrimitive keepMounted className="fm-menu-indicator">
      {(state) => (state.checked ? <Check aria-hidden="true" /> : null)}
    </MenuItemIndicatorPrimitive>
  );
  return (
    <MenuCheckboxItemPrimitive
      className={mergeClass<MenuCheckboxItemState>("fm-menu-item", className)}
      {...props}
    >
      {typeof children === "function" ? (
        (state) => (
          <>
            {indicator}
            {children(state)}
          </>
        )
      ) : (
        <>
          {indicator}
          {children}
        </>
      )}
    </MenuCheckboxItemPrimitive>
  );
}

function MenuRadioItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof MenuRadioItemPrimitive>) {
  const indicator = (
    <MenuItemIndicatorPrimitive keepMounted className="fm-menu-indicator">
      {(state) => (state.checked ? <Check aria-hidden="true" /> : null)}
    </MenuItemIndicatorPrimitive>
  );
  return (
    <MenuRadioItemPrimitive
      className={mergeClass<MenuRadioItemState>("fm-menu-item", className)}
      {...props}
    >
      {typeof children === "function" ? (
        (state) => (
          <>
            {indicator}
            {children(state)}
          </>
        )
      ) : (
        <>
          {indicator}
          {children}
        </>
      )}
    </MenuRadioItemPrimitive>
  );
}

function MenuSubTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof MenuSubTriggerPrimitive>) {
  const chevron = <ChevronRight className="ml-auto size-3.5" aria-hidden="true" />;
  return (
    <MenuSubTriggerPrimitive
      className={mergeClass<MenuTriggerState>("fm-menu-item", className)}
      {...props}
    >
      {typeof children === "function" ? (
        (state) => (
          <>
            {children(state)}
            {chevron}
          </>
        )
      ) : (
        <>
          {children}
          {chevron}
        </>
      )}
    </MenuSubTriggerPrimitive>
  );
}

function MenuItemIndicator({
  className,
  ...props
}: React.ComponentProps<typeof MenuItemIndicatorPrimitive>) {
  return (
    <MenuItemIndicatorPrimitive className={mergeClass("fm-menu-indicator", className)} {...props} />
  );
}

function MenuGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof MenuGroupLabelPrimitive>) {
  return (
    <MenuGroupLabelPrimitive className={mergeClass("fm-menu-group-label", className)} {...props} />
  );
}

function MenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof MenuSeparatorPrimitive>) {
  return (
    <MenuSeparatorPrimitive className={mergeClass("fm-menu-separator", className)} {...props} />
  );
}

function MenuShortcut({ className, ...props }: React.ComponentProps<typeof MenuShortcutPrimitive>) {
  return <MenuShortcutPrimitive className={mergeClass("fm-menu-shortcut", className)} {...props} />;
}

export {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuContextTrigger,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemIcon,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuShortcut,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
  createMenuController,
  type MenuProps,
};
