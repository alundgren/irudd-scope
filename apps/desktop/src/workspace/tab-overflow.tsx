import {
  useEffect,
  useRef,
  useState,
  type ElementType,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Popover } from "@base-ui/react/popover";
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
import { Button } from "../renderer/components/ui/button.tsx";
import { Input } from "../renderer/components/ui/input.tsx";
import { findPlugin, tabArtifactId, tabLabel } from "../plugins/registry.renderer.ts";
import type { TabLabelContext } from "../plugins/api.ts";
import { isBuiltinTab } from "../plugins/registry.ts";
import type { Tab } from "./contract.ts";
import { TRASH_RETENTION_MS, type RetainedTab, type TrashEntry } from "./retention.ts";
import { TabPermanence } from "./tab-permanence.tsx";
import { EmptyTrash } from "./empty-trash.tsx";
import type { TabDrag } from "./use-tab-drag.ts";

// The drawer hangs under the strip, flush with the window's left edge: past the 3 px between
// the count plate and the strip's foot and the 2 px line below it, and back over the strip's
// 6 px side padding.
const STRIP_TO_DRAWER = 5;
const STRIP_INSET = 6;

// Search's Workspace controls open these tabs, so the drawer leaves them out.
const WORKSPACE_CONTROL_TAB_TYPES = new Set([
  "memory",
  "prompts",
  "sketchpad",
  "harnesses",
  "sessions",
]);

// The lead icon of a drawer row when the tab's plugin names none.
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
// The enamel colour of a drawer row's kind tile and kind name. Other tabs get the plain tile.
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
  selectedId: string | null;
  artifacts: ReadonlyMap<string, Artifact>;
  unread: ReadonlySet<string>;
  unreadTabs: ReadonlySet<string>;
  labels: TabLabelContext;
  onSelect: (id: string) => void;
  onPermanent: (id: string, permanent: boolean) => Promise<void>;
  onRestore: (id: string) => Promise<void>;
  drag: TabDrag;
  onOpenChange: (open: boolean) => void;
  onEmptyTrash: (entries: readonly TrashEntry[]) => Promise<unknown>;
};
type RetentionFilter = "all" | "permanent" | "temporary";

const drawerTabs = (tabs: readonly Tab[]) =>
  tabs.filter((tab) => !WORKSPACE_CONTROL_TAB_TYPES.has(tab.type));

export function TabOverflow({
  hiddenIds,
  tabButtons,
  open,
  restoreFocus,
  ...drawer
}: DrawerTabs & {
  hiddenIds: ReadonlySet<string>;
  tabButtons: RefObject<Map<string, HTMLButtonElement>>;
  open: boolean;
  restoreFocus: boolean;
}) {
  const { unread, unreadTabs, drag, onOpenChange } = drawer;
  const tabs = drawerTabs(drawer.tabs);
  const [filter, setFilter] = useState<RetentionFilter>("all");
  const input = useRef<HTMLInputElement>(null);
  const chosen = useRef<string | null>(null);
  const hasUnread = tabs.some(
    (tab) =>
      hiddenIds.has(tab.id) && (unread.has(tabArtifactId(tab) ?? "") || unreadTabs.has(tab.id)),
  );
  const drawerLabel = `Tabs and Trashcan, ${tabs.length} active ${tabs.length === 1 ? "tab" : "tabs"}`;

  function changeOpen(value: boolean) {
    onOpenChange(value);
    if (value) chosen.current = null;
  }

  return (
    <Popover.Root open={open} modal="trap-focus" onOpenChange={changeOpen}>
      <Popover.Trigger
        render={<Button variant="ghost" className="tab-overflow-trigger" />}
        aria-label={drawerLabel}
        title={drawerLabel}
        {...drag.drawerTrigger(() => changeOpen(true))}
      >
        <PanelLeft aria-hidden="true" />
        <span>{tabs.length}</span>
        {hasUnread && <span className="unread-dot" role="img" aria-label="Updated artifact" />}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align="start"
          sideOffset={STRIP_TO_DRAWER}
          alignOffset={-STRIP_INSET}
          collisionPadding={0}
          // Fixed, so a drawer one subpixel taller than the window never makes the page scroll.
          positionMethod="fixed"
          collisionAvoidance={{ side: "none", align: "shift", fallbackAxisSide: "none" }}
          className="tab-overflow-positioner"
        >
          <Popover.Popup
            className="tab-overflow-popup"
            initialFocus={drag.draggingId ? false : input}
            finalFocus={() =>
              restoreFocus &&
              (chosen.current ? (tabButtons.current.get(chosen.current) ?? false) : true)
            }
          >
            <TabDrawer
              {...drawer}
              filter={filter}
              onFilter={setFilter}
              input={input}
              chosen={chosen}
              Title={Popover.Title}
              close={
                <Popover.Close
                  render={<Button variant="ghost" size="icon-xs" aria-label="Close tab picker" />}
                >
                  <X />
                </Popover.Close>
              }
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * What the drawer holds: search, the retention keys, the tab rows and the Trashcan. It mounts
 * when the drawer opens, so each opening starts on the active tabs with an empty search.
 */
export function TabDrawer({
  tabs: allTabs,
  retainedTabs,
  selectedId,
  artifacts,
  unread,
  unreadTabs,
  labels,
  onSelect,
  onPermanent,
  onRestore,
  drag,
  onOpenChange,
  onEmptyTrash,
  filter,
  onFilter,
  input,
  chosen,
  startIn = "active",
  Title,
  close,
}: DrawerTabs & {
  filter: RetentionFilter;
  onFilter: (filter: RetentionFilter) => void;
  input: RefObject<HTMLInputElement | null>;
  /** The tab picked from the drawer, which takes focus when the drawer closes. */
  chosen: RefObject<string | null>;
  /** The view the drawer opens on. The Storybook shows the Trashcan without a click. */
  startIn?: "active" | "trash";
  Title: ElementType<{ className?: string; children: ReactNode }>;
  close: ReactNode;
}) {
  const tabs = drawerTabs(allTabs);
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const [section, setSection] = useState<"active" | "trash">(startIn);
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
    const permanent = isBuiltinTab(tab) || (entry?.permanent ?? false);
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
        <Title className="sr-only">Active tabs</Title>
      ) : (
        <div className="tab-overflow-heading">
          <Title>Trashcan</Title>
          <span>
            <Button variant="ghost" size="sm" onClick={() => setSection("active")}>
              <ArrowLeft /> Active
            </Button>
          </span>
          {close}
        </div>
      )}
      <div className="workspace-search-field">
        <Search aria-hidden="true" />
        <Input
          ref={input}
          aria-label="Search tabs"
          placeholder="Search titles, names, and kinds…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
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
        <div className="tab-retention-filters fm-seg" aria-label="Filter active tabs">
          {(["all", "permanent", "temporary"] as const).map((value) => (
            <Button
              key={value}
              variant="ghost"
              size="sm"
              aria-pressed={filter === value}
              onClick={() => onFilter(value)}
            >
              {value === "all" ? "All" : value === "permanent" ? "Permanent" : "Temporary"}
            </Button>
          ))}
        </div>
      ) : (
        <p className="retention-note">Tabs stay here for 7 days. Restore one to use it again.</p>
      )}
      <div className="tab-overflow-results" ref={results}>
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
                {pending === tab.id
                  ? "Restoring…"
                  : `Restore · ${Math.max(1, Math.ceil((trashedAt + TRASH_RETENTION_MS - now) / 86_400_000))}d left`}
              </small>
            </button>
          ) : (
            <div
              className={`tab-drawer-row${tab.id === selectedId ? " selected" : ""}`}
              key={tab.id}
              data-kind={TAB_TYPE_KINDS[tab.type] ?? "tool"}
              {...drag.row(tab.id, "vertical")}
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
                      isBuiltinTab(tab)
                        ? "Drag or Alt and arrow keys to reorder. Delete closes this built-in tab."
                        : "Drag to reorder or drop onto Trashcan. Alt and arrow keys reorder; Delete moves to Trashcan."
                    }
                    title={title}
                    onKeyDown={(event) =>
                      drag.keyboard(
                        event,
                        tab.id,
                        entries.map((other) => other.tab.id),
                        "vertical",
                      )
                    }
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
            </div>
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
      </div>
      {section === "active" ? (
        <div className="tab-drawer-footer">
          <Button variant="ghost" size="sm" onClick={() => setSection("trash")} {...drag.trash}>
            <Trash2 /> Trashcan
          </Button>
        </div>
      ) : (
        <EmptyTrash
          key={JSON.stringify(trashEntries)}
          entries={trashEntries}
          onEmpty={onEmptyTrash}
        />
      )}
    </div>
  );
}
