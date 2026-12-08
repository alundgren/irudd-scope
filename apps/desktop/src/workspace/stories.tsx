import { useRef, useState } from "react";
import type { Artifact } from "@irudd-scope/protocol";
import { X } from "lucide-react";
import { Button } from "../renderer/components/ui/button.tsx";
import { Hold, Story } from "../renderer/storybook/story.tsx";
import type { TabLabelContext } from "../plugins/api.ts";
import { pluginForArtifact } from "../plugins/registry.renderer.ts";
import type { Tab } from "./contract.ts";
import type { RetainedTab } from "./retention.ts";
import { TabBar } from "./tab-bar.tsx";
import { TabDrawer } from "./tab-overflow.tsx";
import { useTabDrag } from "./use-tab-drag.ts";

// Everything below is invented: no tab, artifact or remote here exists on this desktop.
const GROUP = "00000000-0000-4000-8000-00000000000a";
const REMOTES: Record<string, string> = {
  "00000000-0000-4000-8000-0000000000b1": "build-box",
  "00000000-0000-4000-8000-0000000000b2": "gpu-rig-02.tail5db861.ts.net",
};
const labels: TabLabelContext = { remoteName: (id) => REMOTES[id], platform: "win32" };
const STAMP = "2026-12-01T09:00:00.000Z";
const NOW = Date.parse("2026-12-08T09:00:00.000Z");

/** Tab IDs differ between specimens, so two strips never share an element ID. */
const tabId = (specimen: number, tab: number) =>
  `00000000-0000-4000-8000-${String(specimen).padStart(4, "0")}${String(tab).padStart(8, "0")}`;

function artifact(id: string, title: string, kind: string, mediaType: string): Artifact {
  return {
    id,
    title,
    kind,
    mediaType,
    name: id,
    revision: 1,
    createdAt: STAMP,
    updatedAt: STAMP,
    size: 2048,
    blob: "0".repeat(64),
    fileName: `${id}.txt`,
  };
}
const ARTIFACTS = [
  artifact("pairing-log", "Pairing log", "markdown", "text/markdown"),
  artifact("remote-status-chip", "Remote status chip", "html", "text/html"),
  artifact("hub-buffering", "Hub buffering plan", "plan", "application/json"),
  artifact("week-49", "Week 49 retrospective", "retro", "application/json"),
  artifact("review-inbox", "Review inbox", "pull-requests", "text/html"),
];
const artifacts = new Map(ARTIFACTS.map((entry) => [entry.id, entry]));

function publishedTab(specimen: number, index: number, artifactId: string): Tab {
  const published = artifacts.get(artifactId)!;
  const plugin = pluginForArtifact(published);
  return {
    id: tabId(specimen, index),
    groupId: GROUP,
    type: plugin.type,
    title: published.title,
    state: plugin.publication!.state(published),
  };
}
function folderTab(specimen: number, index: number, machineId: string, path: string): Tab {
  return {
    id: tabId(specimen, index),
    groupId: GROUP,
    type: "folder",
    title: path.split("/").at(-1)!,
    state: {
      version: 1,
      data: {
        machineId,
        path,
        expanded: [],
        filter: "",
        showIgnored: false,
        selectedPath: null,
        revision: 1,
      },
    },
  };
}
function plainTab(specimen: number, index: number, type: string, title: string): Tab {
  return {
    id: tabId(specimen, index),
    groupId: GROUP,
    type,
    title,
    state: { version: 1, data: {} },
  };
}

const [SHORT_REMOTE, LONG_REMOTE] = Object.keys(REMOTES) as [string, string];
/** One of each tab the strip and the drawer can show, in a fixed order. */
function specimenTabs(specimen: number) {
  const tabs = [
    folderTab(specimen, 1, SHORT_REMOTE, "/srv/irudd-scope/apps/hub"),
    publishedTab(specimen, 2, "pairing-log"),
    publishedTab(specimen, 3, "remote-status-chip"),
    publishedTab(specimen, 4, "hub-buffering"),
    publishedTab(specimen, 5, "week-49"),
    plainTab(specimen, 6, "sessions", "Agent sessions"),
    plainTab(specimen, 7, "canvas", "Hub pairing redesign"),
  ];
  const names = ["remote", "normal", "unread", "permanent", "temporary", "builtin", "canvas"];
  return { tabs, ids: Object.fromEntries(names.map((name, index) => [name, tabs[index]!.id])) };
}
const retained = (tab: Tab, permanent: boolean, trashedAt: number | null = null): RetainedTab => ({
  tab,
  permanent,
  lastVisibleAt: NOW,
  trashedAt,
});
const nothing = () => {};
const settled = async () => {};

function Strip({
  specimen,
  selected: initial,
  unreadDrawer,
  newArtifacts,
}: {
  specimen: number;
  selected: "canvas" | "builtin" | "permanent";
  /** Marks the first tab unread, for a strip too narrow to show it. */
  unreadDrawer?: boolean;
  /** An unread artifact with no open tab, which the search button reports. */
  newArtifacts?: boolean;
}) {
  const [{ tabs, ids }] = useState(() => specimenTabs(specimen));
  const [selected, setSelected] = useState(ids[initial]!);
  const [permanent, setPermanent] = useState(() => new Set([ids.permanent!]));
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const controlsButton = useRef<HTMLButtonElement>(null);
  return (
    <TabBar
      tabs={tabs}
      retainedTabs={tabs.map((tab) => retained(tab, permanent.has(tab.id)))}
      onPermanent={async (id, value) => {
        setPermanent((current) => {
          const next = new Set(current);
          if (value) next.add(id);
          else next.delete(id);
          return next;
        });
      }}
      onRestore={settled}
      onVisible={nothing}
      selectedId={selected}
      artifacts={artifacts}
      unread={new Set(["remote-status-chip", ...(newArtifacts ? ["not-open-anywhere"] : [])])}
      unreadTabs={new Set(unreadDrawer ? [ids.remote!] : [])}
      labels={labels}
      tabButtons={tabButtons}
      controlsButton={controlsButton}
      searchOpen={false}
      overflowOpen={false}
      onOverflowChange={nothing}
      restoreOverflowFocus={false}
      onSelect={setSelected}
      onReorder={nothing}
      onClose={settled}
      onTrash={settled}
      onEmptyTrash={settled}
      onSearch={nothing}
    />
  );
}

export function StripStories() {
  return (
    <>
      <Story
        title="Strip"
        note="Remote, normal, unread, permanent bolt, temporary, built-in lock and the selected plate"
        surface="mat"
        flush
        wide
      >
        <Strip specimen={1} selected="canvas" />
      </Story>
      <Story
        title="Temporary tab under the pointer"
        note="The outline bolt and close appear without moving the tab"
        surface="mat"
        flush
        wide
      >
        <Hold hover=".artifact-tab:nth-child(5)">
          <Strip specimen={2} selected="canvas" />
        </Hold>
      </Story>
      <Story
        title="Bolt and close under the pointer"
        note="The permanent tab's filled bolt and the selected tab's close"
        surface="mat"
        flush
        wide
      >
        <Hold hover=".artifact-tab:nth-child(4) .tab-permanent, .artifact-tab.selected .tab-close">
          <Strip specimen={3} selected="permanent" />
        </Hold>
      </Story>
      <Story
        title="Built-in tab selected"
        note="Lock and close share one midline"
        surface="mat"
        flush
        wide
      >
        <Strip specimen={4} selected="builtin" />
      </Story>
      <Story
        title="Keyboard focus"
        note="On an unselected tab and on the search button"
        surface="mat"
        flush
        wide
      >
        <Hold focus=".artifact-tab:nth-child(2) .tab-title, .search-trigger">
          <Strip specimen={5} selected="canvas" />
        </Hold>
      </Story>
      <Story
        title="Narrow strip"
        note="Tabs that do not fit wait in the drawer; its count shows their unread dot, and the search button shows new artifacts"
        surface="mat"
        flush
      >
        <Strip specimen={6} selected="canvas" unreadDrawer newArtifacts />
      </Story>
      <Story title="Count plate held down" note="As while the drawer is open" surface="mat" flush>
        <Hold active=".tab-overflow-trigger">
          <Strip specimen={7} selected="canvas" />
        </Hold>
      </Story>
    </>
  );
}

function Drawer({
  specimen,
  startIn = "active",
  filter: initialFilter = "all",
}: {
  specimen: number;
  startIn?: "active" | "trash";
  filter?: "all" | "permanent" | "temporary";
}) {
  const [{ tabs, trash, ids }] = useState(() => {
    const base = specimenTabs(specimen);
    return {
      ...base,
      tabs: [
        base.tabs[6]!,
        base.tabs[2]!,
        base.tabs[0]!,
        folderTab(specimen, 8, LONG_REMOTE, "/home/render/farm/queue"),
        plainTab(specimen, 9, "storyboard", "Storyboard draft"),
        base.tabs[3]!,
        publishedTab(specimen, 10, "review-inbox"),
        base.tabs[4]!,
        base.tabs[1]!,
      ],
      trash: [
        retained(
          plainTab(specimen, 11, "canvas", "Old onboarding sketch"),
          false,
          NOW - 86_400_000,
        ),
        retained(folderTab(specimen, 12, "local", "/tmp/scratch"), false, NOW - 5 * 86_400_000),
      ],
    };
  });
  const [selected, setSelected] = useState(ids.canvas!);
  const [permanent, setPermanent] = useState(() => new Set([ids.permanent!]));
  const [filter, setFilter] = useState(initialFilter);
  const input = useRef<HTMLInputElement>(null);
  const chosen = useRef<string | null>(null);
  const drag = useTabDrag(nothing, settled);
  return (
    <div className="tab-overflow-popup story-drawer">
      <TabDrawer
        tabs={tabs}
        retainedTabs={[...tabs.map((tab) => retained(tab, permanent.has(tab.id))), ...trash]}
        selectedId={selected}
        artifacts={artifacts}
        unread={new Set(["remote-status-chip"])}
        unreadTabs={new Set()}
        labels={labels}
        onSelect={setSelected}
        onPermanent={async (id, value) => {
          setPermanent((current) => {
            const next = new Set(current);
            if (value) next.add(id);
            else next.delete(id);
            return next;
          });
        }}
        onRestore={settled}
        drag={drag}
        onOpenChange={nothing}
        onEmptyTrash={settled}
        filter={filter}
        onFilter={setFilter}
        input={input}
        chosen={chosen}
        startIn={startIn}
        Title="h2"
        close={
          <Button variant="ghost" size="icon-xs" aria-label="Close tab picker">
            <X />
          </Button>
        }
      />
    </div>
  );
}

export function DrawerStories() {
  return (
    <>
      <Story
        title="Drawer"
        note="Selected plate, unread, remote tags short and long, an unavailable tab, a permanent bolt and a built-in lock"
        surface="mat"
      >
        <Drawer specimen={21} />
      </Story>
      <Story title="Search focused" note="The field while typing" surface="mat">
        <Hold focus=".workspace-search-field input">
          <Drawer specimen={22} />
        </Hold>
      </Story>
      <Story
        title="Rows under the pointer and the keyboard"
        note="Second row hovered, fourth focused"
        surface="mat"
      >
        <Hold
          hover=".tab-drawer-row:nth-child(2)"
          focus=".tab-drawer-row:nth-child(4) .tab-drawer-select"
        >
          <Drawer specimen={23} />
        </Hold>
      </Story>
      <Story title="Permanent only" note="The middle key held" surface="mat">
        <Drawer specimen={24} filter="permanent" />
      </Story>
      <Story
        title="Trashcan"
        note="Restore rows and the interlock that empties it. Nothing here is deleted."
        surface="mat"
      >
        <Drawer specimen={25} startIn="trash" />
      </Story>
    </>
  );
}
