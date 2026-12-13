import type { ComponentType } from "react";
import type { LucideIcon } from "lucide-react";
import type { Artifact } from "@irudd-scope/protocol";
import type {
  OverlayName,
  OverlayPosition,
  Tab,
  TabState,
  WorkspaceFlushPurpose,
} from "../workspace/contract.ts";
import type { TabEvents } from "./events.ts";

export type TabCommand = {
  readonly id: string;
  readonly title: string;
  readonly keywords: string;
  readonly icon: LucideIcon;
  readonly onSelect: () => void;
  readonly pressed?: boolean;
  readonly shortcut?: string;
};

export type TabContext = {
  tabId: string;
  groupId: string;
  events: TabEvents;
  updateState: (state: TabState) => void;
  updateOverlayPosition: (name: OverlayName, position: OverlayPosition | undefined) => void;
  onBeforeClose: (save: (purpose: WorkspaceFlushPurpose) => Promise<void>) => () => void;
  /** Renames the tab, for views whose title the person edits, such as a canvas name. */
  rename: (title: string) => void;
  /** Closes this tab the way the strip's close button does. */
  close: () => void;
  /**
   * Offers Escape to the view after fullscreen View or Present has gone back to Edit and before
   * fullscreen ends. The handler returns true when it used the key, such as closing a card editor.
   */
  onEscape: (handler: () => boolean) => () => void;
  /**
   * Registers commands shown in the Current tab section of the Cmd+K palette while this tab is
   * active. Calling it replaces the tab's previous commands; the host clears them on unmount.
   */
  setTabCommands: (commands: readonly TabCommand[]) => void;
};
/** How the strip, tooltip, and drawer describe a tab that is not a publication. */
export type TabLabel = {
  title: string;
  /** Leads the tab's drawer row, so its kind is visible at a glance. */
  icon?: LucideIcon;
  /** The remote machine: a prefix of the title in the strip, a label tape in the drawer. */
  machine?: string;
  /** The drawer's second line. */
  detail: string;
  tooltip: string;
  /** Extra text the drawer search matches. */
  keywords: string;
};
export type TabLabelContext = { remoteName: (id: string) => string | undefined; platform: string };
export type TabProps = {
  active: boolean;
  tab: Tab;
  context: TabContext;
  focus: boolean;
  viewing: boolean;
  artifact?: Artifact;
};
export type TabPlugin = {
  type: string;
  View: ComponentType<TabProps>;
  label?: (tab: Tab, context: TabLabelContext) => TabLabel;
  publication?: {
    accepts: (artifact: Artifact) => boolean;
    artifactId: (state: TabState) => string;
    state: (artifact: Artifact) => TabState;
  };
};
