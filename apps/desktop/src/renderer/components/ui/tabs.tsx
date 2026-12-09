import {
  Tabs,
  TabsIndicator,
  TabsList as TabsListPrimitive,
  TabsPanel,
  TabsTab,
  TabsTabIcon,
  createTabsController,
  type TabsListState,
} from "@ui-sdk/react/tabs";
import { cn } from "cn";
import type * as React from "react";

function TabsList({ className, ...props }: React.ComponentProps<typeof TabsListPrimitive>) {
  const mergedClassName =
    typeof className === "function"
      ? (state: TabsListState) => cn("fm-tabs", className(state))
      : cn("fm-tabs", className);
  return <TabsListPrimitive className={mergedClassName} {...props} />;
}

export { Tabs, TabsIndicator, TabsList, TabsPanel, TabsTab, TabsTabIcon, createTabsController };
