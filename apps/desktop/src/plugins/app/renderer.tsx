import { AppWindow } from "lucide-react";
import { lazy } from "react";
import type { TabPlugin } from "../api.ts";
import { APP_TAB_TYPE } from "./contract.ts";

const AppView = lazy(() => import("./view.tsx").then((module) => ({ default: module.AppView })));

export const appPlugin: TabPlugin = {
  type: APP_TAB_TYPE,
  View: ({ tab, context, active, viewing }) => (
    <AppView tab={tab} context={context} active={active} viewing={viewing} />
  ),
  label: (tab) => ({
    title: tab.title,
    icon: AppWindow,
    detail: "App",
    tooltip: `${tab.title}\nApp`,
    keywords: "app application prototype tool interactive",
  }),
};
