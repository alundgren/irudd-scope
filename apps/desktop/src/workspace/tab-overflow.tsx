import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { cn } from "cn";
import {
  ArrowLeft,
  CircleAlert,
  File,
  FileCode,
  FileText,
  GitPullRequest,
  History,
  Image,
  ListChecks,
  PanelLeft,
  RotateCcw,
  Search,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import type { Artifact } from "@irudd-scope/protocol";
import { Button, buttonVariants } from "../renderer/components/ui/button.tsx";
import { Input } from "../renderer/components/ui/input.tsx";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "../renderer/components/ui/popover.tsx";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "../renderer/components/ui/segmented-control.tsx";
import {
  TabDockDrawer,
  TabDockDrawerTrigger,
  TabDockRow,
  TabDockTrash,
} from "../renderer/primitives/tab-dock-react.tsx";
import { findPlugin, tabArtifactId, tabLabel } from "../plugins/registry.renderer.ts";
import type { TabLabelContext } from "../plugins/api.ts";
import { canTrashTab, isAlwaysPermanentTab, isBuiltinTab } from "../plugins/registry.ts";
import type { Tab } from "./contract.ts";
import { TRASH_RETENTION_MS, type RetainedTab, type TrashSummary } from "./retention.ts";
import { TabPermanence } from "./tab-permanence.tsx";
import { EmptyTrash } from "./empty-trash.tsx";

const STRIP_TO_DRAWER = 5;
const STRIP_INSET = 6;

const TAB_TYPE_ICONS: Record<string, LucideIcon> = {
  plan: ListChecks,
  retro: History,
  "pull-requests": GitPullRequest,
  "github-workspace": GitPullRequest,
};
const ARTIFACT_KIND_ICONS: Record<string, LucideIcon> = {
  html: FileCode,
  markdown: FileText,
  text: FileText,
  image: Image,
};
const TAB_TYPE_KINDS: Record<string, string> = {
  canvas: "canvas",
  plan: "plan",
  retro: "retro",
  folder: "folder",
  file: "document",
  "pull-requests": "pulls",
  "github-workspace": "pulls",
};

type DrawerTabs = {
  tabs: readonly Tab[];
  retainedTabs: readonly RetainedTab[];
  trashSummary: TrashSummary;
  selectedId: string | null;
  artifacts: ReadonlyMap<string, Artifact>;
  unread: ReadonlySet<string>;
  unreadTabs: ReadonlySet<string>;
  labels: TabLabelContext;
  onSelect: (id: string) => void;
  onPermanent: (id: string, permanent: boolean) => Promise<void>;
  onRestore: (id: string) => Promise<void>;
  onOpenChange: (open: boolean) => void;
};
type RetentionFilter = "all" | "permanent" | "temporary";

const drawerTabs = (tabs: readonly Tab[]) => tabs.filter((tab) => !isBuiltinTab(tab));

export function TabOverflow({
  hiddenIds,
  tabButtons,
  open,
  restoreFocus,
  dragging = false,
  suppressOutsideDismiss,
  ...drawer
}: DrawerTabs & {
  hiddenIds: ReadonlySet<string>;
  tabButtons: RefObject<Map<string, HTMLButtonElement>>;
  open: boolean;
  restoreFocus: boolean;
  dragging?: boolean;
  suppressOutsideDismiss?: () => boolean;
}) {
  const { unread, unreadTabs, onOpenChange } = drawer;
  const tabs = drawerTabs(drawer.tabs);
  const [filter, setFilter] = useState<RetentionFilter>("all");
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef<string | null>(null);
  useEffect(() => {
    if (open) chosen.current = null;
  }, [open]);
  const hasUnread = tabs.some(
    (tab) =>
      hiddenIds.has(tab.id) && (unread.has(tabArtifactId(tab) ?? "") || unreadTabs.has(tab.id)),
  );
  const drawerLabel = `Tabs and Trashcan, ${tabs.length} active ${tabs.length === 1 ? "tab" : "tabs"}`;

  function handleOpenChange(value: boolean, details: { reason: string; cancel: () => void }) {
    if (
      !value &&
      suppressOutsideDismiss?.() &&
      (details.reason === "outside-press" || details.reason === "focus-out")
    ) {
      details.cancel();
      return;
    }
    onOpenChange(value);
    if (value) chosen.current = null;
  }

  return (
    <Popover open={open} modal="trap-focus" onOpenChange={handleOpenChange}>
      <TabDockDrawerTrigger className="contents">
        <PopoverTrigger
          ref={trigger}
          className={cn(buttonVariants({ variant: "ghost" }), "tab-overflow-trigger")}
          aria-label={drawerLabel}
          title={drawerLabel}
        >
          <PanelLeft aria-hidden="true" />
          <span>{tabs.length}</span>
          {hasUnread && <span className="unread-dot" role="img" aria-label="Updated artifact" />}
        </PopoverTrigger>
      </TabDockDrawerTrigger>
      <PopoverContent
        // Render outside .workspace-bar so macOS app-region: drag never inherits onto the drawer or ::backdrop.
        container={document.body}
        side="bottom"
        align="start"
        sideOffset={STRIP_TO_DRAWER}
        alignOffset={-STRIP_INSET}
        collisionPadding={0}
        className="tab-overflow-popup"
        initialFocus={dragging ? "none" : () => input.current}
        finalFocus={
          restoreFocus
            ? () =>
                chosen.current ? (tabButtons.current.get(chosen.current) ?? null) : trigger.current
            : "none"
        }
      >
        <TabDrawer
          {...drawer}
          open={open}
          filter={filter}
          onFilter={setFilter}
          input={input}
          chosen={chosen}
        />
      </PopoverContent>
    </Popover>
  );
}

function TabDrawer({
  tabs: allTabs,
  retainedTabs,
  trashSummary,
  selectedId,
  artifacts,
  unread,
  unreadTabs,
  labels,
  onSelect,
  onPermanent,
  onRestore,
  onOpenChange,
  filter,
  onFilter,
  input,
  chosen,
  open,
}: DrawerTabs & {
  open: boolean;
  filter: RetentionFilter;
  onFilter: (filter: RetentionFilter) => void;
  input: RefObject<HTMLInputElement | null>;
  chosen: RefObject<string | null>;
}) {
  const tabs = drawerTabs(allTabs);
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const [section, setSection] = useState<"active" | "trash">("active");
  // The drawer can stay mounted while closed, so each opening starts on the active tabs
  // with an empty search instead of where the last visit ended.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setSection("active");
      setQuery("");
    }
  }
  const [pending, setPending] = useState<string | null>(null);
  const results = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const retention = new Map(retainedTabs.map((entry) => [entry.tab.id, entry]));
  const trash = retainedTabs
    .filter((entry) => entry.trashedAt !== null)
    .toSorted((a, b) => b.trashedAt! - a.trashedAt! || a.tab.id.localeCompare(b.tab.id));
  const ordered = section === "trash" ? trash.map((entry) => entry.tab) : tabs;
  const isUnread = (tab: Tab) => unread.has(tabArtifactId(tab) ?? "") || unreadTabs.has(tab.id);
  const entries = ordered.flatMap((tab) => {
    const entry = retention.get(tab.id);
    const artifactId = tabArtifactId(tab);
    const artifact = artifacts.get(artifactId ?? "");
    const label = tabLabel(tab, labels);
    const title = artifact?.title ?? tab.title;
    const kind = label?.detail ?? artifact?.kind ?? tab.type;
    const name = artifact?.name;
    const permanent = isAlwaysPermanentTab(tab) || (entry?.permanent ?? false);
    if (section === "active" && filter !== "all" && permanent !== (filter === "permanent"))
      return [];
    if (
      needle &&
      !`${title} ${kind} ${name ?? ""} ${label?.keywords ?? ""}`.toLowerCase().includes(needle)
    )
      return [];
    return [
      {
        tab,
        title,
        kind,
        name,
        machine: label?.machine,
        Icon:
          label?.icon ??
          TAB_TYPE_ICONS[tab.type] ??
          ARTIFACT_KIND_ICONS[artifact?.kind ?? ""] ??
          File,
        permanent,
        unavailable: !findPlugin(tab.type),
        unread: isUnread(tab),
        trashedAt: entry?.trashedAt ?? null,
      },
    ];
  });
  const trashEntries = trash.map((entry) => ({ id: entry.tab.id, trashedAt: entry.trashedAt! }));

  function navigate(event: KeyboardEvent) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    const buttons = Array.from(
      results.current?.querySelectorAll<HTMLButtonElement>("[data-tab-result]") ?? [],
    );
    if (!buttons.length) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0 && document.activeElement !== input.current) return;
    event.preventDefault();
    if (event.key === "Enter") buttons[Math.max(0, index)]?.click();
    else {
      const next =
        index < 0
          ? event.key === "ArrowDown"
            ? 0
            : buttons.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
  }
  async function restore(id: string) {
    setPending(id);
    try {
      await onRestore(id);
      chosen.current = id;
      onOpenChange(false);
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="contents" onKeyDown={navigate}>
      {section === "active" ? (
        <PopoverTitle className="sr-only">Active tabs</PopoverTitle>
      ) : (
        <div className="tab-overflow-heading">
          <PopoverTitle>Trashcan</PopoverTitle>
          <span>
            <Button variant="ghost" size="sm" onClick={() => setSection("active")}>
              <ArrowLeft /> Active
            </Button>
          </span>
          <PopoverClose
            className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
            aria-label="Close tab picker"
          >
            <X />
          </PopoverClose>
        </div>
      )}
      <div className="workspace-search-field">
        <Search aria-hidden="true" />
        <Input
          ref={input}
          aria-label="Search tabs"
          placeholder="Search titles, names, and kinds…"
          value={query}
          onValueChange={setQuery}
        />
        {query && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Clear tab search"
            onClick={() => {
              setQuery("");
              input.current?.focus();
            }}
          >
            <X />
          </Button>
        )}
      </div>
      {section === "active" ? (
        <SegmentedControl
          aria-label="Filter active tabs"
          className="tab-retention-filters"
          value={filter}
          onValueChange={(next) => {
            if (next) onFilter(next);
          }}
        >
          <SegmentedControlItem value="all">All</SegmentedControlItem>
          <SegmentedControlItem value="permanent">Permanent</SegmentedControlItem>
          <SegmentedControlItem value="temporary">Temporary</SegmentedControlItem>
        </SegmentedControl>
      ) : (
        <p className="retention-note">Tabs stay here for 7 days. Restore one to use it again.</p>
      )}
      <TabDockDrawer className="tab-overflow-results" ref={results}>
        {entries.map((entry) => {
          const { tab, title, kind, name, machine, Icon, permanent, unavailable, trashedAt } =
            entry;
          return trashedAt !== null ? (
            <button
              key={tab.id}
              className="tab-overflow-result"
              data-tab-result
              title={title}
              disabled={pending === tab.id}
              onClick={() => void restore(tab.id)}
            >
              <RotateCcw aria-hidden="true" />
              <span className="tab-drawer-title">
                <span>{title}</span>
                <small>
                  {name ? `${name} · ` : ""}
                  {kind}
                </small>
              </span>
              <small title={`Deletes ${new Date(trashedAt + TRASH_RETENTION_MS).toLocaleString()}`}>
                {`Restore · ${Math.max(1, Math.ceil((trashedAt + TRASH_RETENTION_MS - now) / 86_400_000))}d left`}
              </small>
            </button>
          ) : (
            <TabDockRow
              value={tab.id}
              className={`tab-drawer-row${tab.id === selectedId ? " selected" : ""}`}
              key={tab.id}
              data-kind={TAB_TYPE_KINDS[tab.type] ?? "tool"}
            >
              <span className="tab-kind">
                <Icon aria-hidden="true" />
              </span>
              <div className="tab-drawer-text">
                <span className="tab-drawer-name">
                  {entry.unread && (
                    <span className="unread-dot" role="img" aria-label="Updated artifact" />
                  )}
                  {unavailable && <CircleAlert role="img" aria-label="Tab type unavailable" />}
                  <button
                    className="tab-drawer-select"
                    data-tab-result
                    aria-label={`${title} ${name ? `${name} · ` : ""}${kind}${machine ? ` · ${machine}` : ""}`}
                    aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown Delete"
                    aria-description={
                      canTrashTab(tab)
                        ? "Drag to reorder or drop onto Trashcan. Alt and arrow keys reorder; Delete moves to Trashcan."
                        : "Drag or Alt and arrow keys to reorder. Delete closes this built-in tab."
                    }
                    title={title}
                    onClick={() => {
                      chosen.current = tab.id;
                      onSelect(tab.id);
                      onOpenChange(false);
                    }}
                  >
                    {title}
                  </button>
                </span>
                <small className="tab-drawer-detail">
                  <span>
                    {name ? `${name} · ` : ""}
                    {kind}
                  </span>
                  {machine && <span className="fm-dymo">{machine}</span>}
                </small>
              </div>
              <TabPermanence
                tab={tab}
                title={title}
                permanent={permanent}
                onPermanent={onPermanent}
              />
            </TabDockRow>
          );
        })}
        {!entries.length && (
          <p className="search-empty" role="status">
            {needle
              ? `No tabs match "${query}".`
              : section === "trash"
                ? "Trashcan is empty."
                : filter === "all"
                  ? "No active tabs."
                  : `No ${filter} tabs.`}
          </p>
        )}
      </TabDockDrawer>
      {section === "active" ? (
        <div className="tab-drawer-footer">
          <TabDockTrash className="contents">
            <Button variant="ghost" size="sm" onClick={() => setSection("trash")}>
              <Trash2 /> Trashcan
            </Button>
          </TabDockTrash>
        </div>
      ) : (
        <EmptyTrash
          key={JSON.stringify(trashEntries)}
          entries={trashEntries}
          summary={trashSummary}
        />
      )}
    </div>
  );
}
