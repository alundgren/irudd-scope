import { lazy } from "react";
import type { TabPlugin } from "../api.ts";
import { SessionsView } from "./view.tsx";

export const sessionsPlugin: TabPlugin = {
  type: "sessions",
  View: SessionsView,
  stories: [
    {
      id: "sessions",
      title: "Agent sessions controls",
      summary: "Page tabs and choices on the bench green, told apart at a glance.",
      Stories: lazy(() =>
        import("./stories.tsx").then((module) => ({ default: module.SessionsStories })),
      ),
    },
  ],
};
