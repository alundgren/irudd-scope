import { lazy } from "react";
import type { StoryChapter } from "./story.tsx";

/** The chapters about shared controls and tokens, which this directory owns. */
export const paletteChapter: StoryChapter = {
  id: "palette",
  title: "Surfaces and palette",
  summary: "The materials, kind tiles, Dymo tags and signal colours the tokens define.",
  Stories: lazy(() =>
    import("./palette-stories.tsx").then((module) => ({ default: module.PaletteStories })),
  ),
};
export const controlChapter: StoryChapter = {
  id: "controls",
  title: "Buttons and controls",
  summary: "Shared controls in each state, on every surface they are used on.",
  Stories: lazy(() =>
    import("./control-stories.tsx").then((module) => ({ default: module.ControlStories })),
  ),
};
export const noticeChapter: StoryChapter = {
  id: "notices",
  title: "Notices and progress",
  summary: "Notices by tone, known progress and work of unknown length.",
  Stories: lazy(() =>
    import("./notice-stories.tsx").then((module) => ({ default: module.NoticeStories })),
  ),
};
export const typeChapter: StoryChapter = {
  id: "type",
  title: "Typography and reading paper",
  summary: "The three bundled typefaces and the Markdown page.",
  Stories: lazy(() =>
    import("./type-stories.tsx").then((module) => ({ default: module.TypeStories })),
  ),
};
