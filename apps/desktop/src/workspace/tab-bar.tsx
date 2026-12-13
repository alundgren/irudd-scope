import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import type { Artifact } from "@irudd-scope/protocol";
import { Search, X } from "lucide-react";
import { Button } from "../renderer/components/ui/button.tsx";
import { TabDock, TabDockStrip, TabDockTab } from "../renderer/primitives/tab-dock-react.tsx";
import { primaryShortcut } from "../renderer/shortcuts.ts";
import { tabArtifactId, tabLabel } from "../plugins/registry.renderer.ts";
import type { TabLabelContext } from "../plugins/api.ts";
import { canTrashTab, isAlwaysPermanentTab, isBuiltinTab } from "../plugins/registry.ts";
import type { Tab } from "./contract.ts";
import type { RetainedTab, TrashSummary } from "./retention.ts";
import { TabPermanence } from "./tab-permanence.tsx";
import { TabOverflow } from "./tab-overflow.tsx";
import type { ReorderTab } from "./use-tab-drag.ts";

export function TabBar({
  tabs,
  retainedTabs,
  trashSummary,
  onPermanent,
  onRestore,
  onVisible,
  selectedId,
  artifacts,
  unread,
  unreadTabs,
  labels,
  tabButtons,
  controlsButton,
  searchOpen,
  overflowOpen,
  onOverflowChange,
  restoreOverflowFocus,
  onSelect,
  onReorder,
  onClose,
  onTrash,
  onSearch,
}: {
  tabs: readonly Tab[];
  retainedTabs: readonly RetainedTab[];
  trashSummary: TrashSummary;
  onPermanent: (id: string, permanent: boolean) => Promise<void>;
  onRestore: (id: string) => Promise<void>;
  onVisible: (ids: string[]) => void;
  selectedId: string | null;
  artifacts: ReadonlyMap<string, Artifact>;
  unread: ReadonlySet<string>;
  unreadTabs: ReadonlySet<string>;
  labels: TabLabelContext;
  tabButtons: RefObject<Map<string, HTMLButtonElement>>;
  controlsButton: RefObject<HTMLButtonElement | null>;
  searchOpen: boolean;
  overflowOpen: boolean;
  onOverflowChange: (open: boolean) => void;
  restoreOverflowFocus: boolean;
  onSelect: (id: string, keyboard?: boolean) => void;
  onReorder: ReorderTab;
  onClose: (id: string) => Promise<void>;
  onTrash: (id: string) => Promise<void>;
  onSearch: () => void;
}) {
  const navigation = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const justDroppedRef = useRef(false);
  const dropResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [capacity, setCapacity] = useState(1);

  useEffect(
    () => () => {
      if (dropResetTimer.current !== null) clearTimeout(dropResetTimer.current);
    },
    [],
  );

  function handleDragChange(next: boolean) {
    draggingRef.current = next;
    setDragging(next);
    if (!next) {
      // Keep the popover open through the release tick so drops inside the drawer commit first.
      justDroppedRef.current = true;
      if (dropResetTimer.current !== null) clearTimeout(dropResetTimer.current);
      dropResetTimer.current = setTimeout(() => {
        justDroppedRef.current = false;
        dropResetTimer.current = null;
      }, 0);
    }
  }

  useLayoutEffect(() => {
    const element = navigation.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const gap = parseFloat(style.columnGap);
      const width =
        element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) + gap;
      const tabWidth = parseFloat(style.getPropertyValue("--tab-min-width")) + gap;
      const pickerWidth = parseFloat(style.getPropertyValue("--tab-picker-width")) + gap;
      setCapacity(Math.floor((width - pickerWidth) / tabWidth));
    };
    const resize = new ResizeObserver(measure);
    measure();
    resize.observe(element);
    return () => resize.disconnect();
  }, []);
  const count = Math.max(1, capacity);
  const availableTabs = tabs.filter((tab) => !tab.hidden);
  let visibleTabs = availableTabs.slice(-count);
  const selected = availableTabs.find((tab) => tab.id === selectedId);
  if (selected && !visibleTabs.includes(selected))
    visibleTabs = [selected, ...visibleTabs.slice(1)];
  const visibleIds = new Set(visibleTabs.map((tab) => tab.id));
  const hiddenIds = new Set(tabs.filter((tab) => !visibleIds.has(tab.id)).map((tab) => tab.id));
  const openArtifacts = new Set(tabs.map(tabArtifactId));
  const visibleKey = visibleTabs.map((tab) => tab.id).join();
  useEffect(() => {
    onVisible(visibleKey ? visibleKey.split(",") : []);
  }, [visibleKey, onVisible]);
  function navigateTabs(event: ReactKeyboardEvent) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!availableTabs.length) return;
    const index = availableTabs.findIndex((tab) => tab.id === selectedId);
    const target =
      event.key === "ArrowRight"
        ? (index + 1) % availableTabs.length
        : event.key === "ArrowLeft"
          ? (index + availableTabs.length - 1) % availableTabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? availableTabs.length - 1
              : undefined;
    if (target === undefined) return;
    event.preventDefault();
    onSelect(availableTabs[target].id, true);
  }
  return (
    <header className="workspace-bar">
      <TabDock
        className="contents"
        items={availableTabs.map((tab) => tab.id)}
        onReorder={(id, targetId, edge) => onReorder(id, targetId, edge)}
        onClose={(id) => void onTrash(id)}
        onOpenRequest={() => onOverflowChange(true)}
        onDragChange={handleDragChange}
      >
        <nav className="tabs" aria-label="Open artifacts" ref={navigation}>
          <TabOverflow
            tabs={tabs}
            retainedTabs={retainedTabs}
            trashSummary={trashSummary}
            onPermanent={onPermanent}
            onRestore={onRestore}
            dragging={dragging}
            suppressOutsideDismiss={() => draggingRef.current || justDroppedRef.current}
            hiddenIds={hiddenIds}
            selectedId={selectedId}
            artifacts={artifacts}
            unread={unread}
            unreadTabs={unreadTabs}
            labels={labels}
            tabButtons={tabButtons}
            onSelect={(id) => onSelect(id, true)}
            open={overflowOpen}
            onOpenChange={onOverflowChange}
            restoreFocus={restoreOverflowFocus}
          />
          <TabDockStrip
            className="contents"
            role="tablist"
            aria-label="Artifacts"
            onKeyDown={navigateTabs}
          >
            {visibleTabs.map((tab) => {
              const { id } = tab;
              const artifactId = tabArtifactId(tab);
              const artifact = artifacts.get(artifactId ?? "");
              const label = tabLabel(tab, labels);
              const title = artifact?.title ?? tab.title;
              const alwaysPermanent = isAlwaysPermanentTab(tab);
              const trashable = canTrashTab(tab);
              const permanent =
                alwaysPermanent ||
                (retainedTabs.find((entry) => entry.tab.id === id)?.permanent ?? false);
              const isSelected = id === selectedId;
              return (
                <TabDockTab
                  value={id}
                  className={`artifact-tab${isSelected ? " selected" : ""}`}
                  key={id}
                >
                  <button
                    ref={(element) => {
                      if (element) tabButtons.current.set(id, element);
                      else tabButtons.current.delete(id);
                    }}
                    className="tab-title"
                    id={`tab-${id}`}
                    role="tab"
                    aria-selected={isSelected}
                    aria-controls={`pane-${id}`}
                    tabIndex={id === selectedId ? 0 : -1}
                    title={label?.tooltip ?? title}
                    aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Delete"
                    aria-description={
                      trashable
                        ? "Drag to reorder. Hold over Tabs and Trashcan to open the drawer and drop onto Trashcan. Alt and arrow keys reorder; Delete moves to Trashcan."
                        : "Drag or Alt and arrow keys to reorder. Delete closes this built-in tab."
                    }
                    onClick={() => onSelect(id)}
                  >
                    <span className="tab-name">{title}</span>
                    {label?.machine && <span className="fm-dymo">{label.machine}</span>}
                  </button>
                  {((artifactId && unread.has(artifactId)) || unreadTabs.has(id)) && (
                    <span
                      className="unread-dot"
                      role="img"
                      aria-label="Updated artifact"
                      title="Artifact updated"
                    />
                  )}
                  <TabPermanence
                    tab={tab}
                    title={title}
                    permanent={permanent}
                    onPermanent={onPermanent}
                  />
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="tab-close"
                    data-tab-drag-ignore
                    aria-label={`Close ${title}`}
                    title={
                      isBuiltinTab(tab)
                        ? "Close tab"
                        : permanent
                          ? "Close tab · Reopen from drawer"
                          : "Move to Trashcan"
                    }
                    onClick={() => onClose(id)}
                  >
                    <X />
                  </Button>
                </TabDockTab>
              );
            })}
          </TabDockStrip>
        </nav>
      </TabDock>
      <Button
        variant="ghost"
        size="icon-sm"
        className="search-trigger"
        ref={controlsButton}
        aria-label="Search and controls"
        title={`Search and controls · ${primaryShortcut("K")}`}
        aria-haspopup="dialog"
        aria-expanded={searchOpen}
        onClick={onSearch}
      >
        <Search />
        {[...unread].some((id) => !openArtifacts.has(id)) && (
          <span className="unread-dot" aria-label="New artifacts" role="img" />
        )}
      </Button>
    </header>
  );
}
