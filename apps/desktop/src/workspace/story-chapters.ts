import { lazy } from "react";
import {
  controlChapter,
  noticeChapter,
  paletteChapter,
  typeChapter,
} from "../renderer/storybook/chapters.ts";
import type { StoryChapter } from "../renderer/storybook/story.tsx";
import { tabPlugins } from "../plugins/registry.renderer.ts";

const stripChapter: StoryChapter = {
  id: "strip",
  title: "Top tab strip",
  summary: "The real tab strip with invented tabs: every tab state, the count plate and search.",
  Stories: lazy(() => import("./stories.tsx").then((module) => ({ default: module.StripStories }))),
};
const drawerChapter: StoryChapter = {
  id: "drawer",
  title: "Drawer and rows",
  summary: "The real drawer contents with invented tabs, including the Trashcan.",
  Stories: lazy(() =>
    import("./stories.tsx").then((module) => ({ default: module.DrawerStories })),
  ),
};

/** Settings → Debug → Storybook, in reading order: shared tokens, the host, then plugins. */
export const storyChapters: readonly StoryChapter[] = [
  paletteChapter,
  stripChapter,
  drawerChapter,
  controlChapter,
  noticeChapter,
  ...tabPlugins.flatMap((plugin) => plugin.stories ?? []),
  typeChapter,
];
