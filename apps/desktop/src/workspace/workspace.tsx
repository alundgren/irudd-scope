import { promptsTabState } from "../plugins/prompts/contract.ts";
import { memoryTabState } from "../plugins/memory/contract.ts";
import { sketchpadTabState } from "../plugins/sketchpad/contract.ts";
import { CANVAS_TAB_TYPE, canvasTabState } from "../plugins/canvas/contract.ts";
import { APP_TAB_TYPE, AppTabState } from "../plugins/app/contract.ts";
import { harnessesTabState } from "../plugins/harnesses/contract.ts";
import { sessionsTabState } from "../plugins/sessions/contract.ts";
import { Schema } from "effect";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  BookOpen,
  Pencil,
  PencilLine,
  Play,
  Shield,
  Terminal,
  Download,
  Maximize2,
  Minimize2,
  Settings,
  X,
  Info,
  Bolt,
  Activity,
  Bot,
  Trash2,
  LayoutDashboard,
} from "lucide-react";
import { Button } from "../renderer/components/ui/button.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../renderer/components/ui/select.tsx";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../renderer/components/ui/dialog.tsx";
import { SettingsViewPanel } from "../renderer/settings-view.tsx";
import { hasPrimaryModifier, primaryShortcut } from "../renderer/shortcuts.ts";
import { SettingsDialog } from "../renderer/settings-dialog.tsx";
import { UpdateNotice } from "../renderer/installation-settings.tsx";
import { MemoryNotice } from "../renderer/memory-settings.tsx";
import type { Artifact } from "@irudd-scope/protocol";
import { SettingsContext } from "../renderer/settings-context.tsx";
import type { SettingsView } from "../settings.ts";
import { useArtifactLibrary } from "../library/use-library.ts";
import { useTabRetention } from "./use-tab-retention.ts";
import { useWorkspace } from "./use-workspace.ts";
import { useRemotes } from "../renderer/remote-names.ts";
import { WorkspaceSearch } from "./search.tsx";

import type { Tab } from "./contract.ts";
import { TabBar } from "./tab-bar.tsx";
import { FloatingOverlay } from "../renderer/components/ui/floating-overlay.tsx";
import { TabHost } from "./tab-host.tsx";
import { TabEventRouter } from "./events.ts";
import { WorkspaceNavigationContext } from "./navigation-context.ts";
import { flushWorkspace } from "./persistence.ts";
import { PresentationPointer } from "./presentation-pointer.tsx";
import { observeFrameKeyboard } from "./frame-documents.ts";
import { canTrashTab, isAlwaysPermanentTab } from "../plugins/registry.ts";
import { pluginForArtifact, tabArtifactId } from "../plugins/registry.renderer.ts";

type FullscreenMode = "edit" | "view" | "present";

function appModeAction(
  tab: Tab | undefined,
  consoleOpen: boolean,
  viewing: boolean,
  onSwitch: (id: string, state: AppTabState) => void,
  onCloseSearch: () => void,
) {
  if (tab?.type !== APP_TAB_TYPE) return [];
  try {
    const state = Schema.decodeUnknownSync(AppTabState)(tab.state);
    const editing = state.data.mode === "edit";
    return [
      {
        id: "app-mode",
        title: editing ? "Use app" : "Edit app",
        keywords: "app mode edit use build preview chat",
        icon: editing ? Play : Pencil,
        onSelect: () => {
          onCloseSearch();
          onSwitch(tab.id, {
            version: 1,
            data: { ...state.data, mode: editing ? "use" : "edit" },
          });
        },
      },
      {
        id: "app-capabilities",
        title: "App capabilities",
        keywords: "app capabilities permissions external links windows grants",
        icon: Shield,
        onSelect: () => {
          onCloseSearch();
          if (!editing) {
            onSwitch(tab.id, {
              version: 1,
              data: { ...state.data, mode: "edit" },
            });
          }
          requestAnimationFrame(() => {
            window.dispatchEvent(
              new CustomEvent("scope:app-open-capabilities", { detail: { tabId: tab.id } }),
            );
          });
        },
      },
      ...(!viewing
        ? [
            {
              id: "app-console",
              title: consoleOpen ? "Close Console" : "Open Console",
              keywords: "app debug console activity ledger logs vfs files errors inspector ui",
              icon: Terminal,
              pressed: consoleOpen,
              onSelect: () => {
                onCloseSearch();
                window.dispatchEvent(
                  new CustomEvent("scope:app-toggle-console", {
                    detail: { tabId: tab.id, open: !consoleOpen },
                  }),
                );
              },
            },
          ]
        : []),
    ];
  } catch {
    return [];
  }
}

export function App({ initialSettings }: { initialSettings: SettingsView | undefined }) {
  const [preferences, setPreferences] = useState(initialSettings);
  const [settings, setSettings] = useState(false);
  const [settingsQuery, setSettingsQuery] = useState("");
  const [search, setSearch] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const [query, setQuery] = useState("");
  const [focus, setFocus] = useState(false);
  const [fullscreenMode, setFullscreenMode] = useState<FullscreenMode>("edit");
  const [details, setDetails] = useState(false);
  const [error, setError] = useState("");
  const [openAppConsoles, setOpenAppConsoles] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const onConsoleState = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string; open?: boolean }>).detail;
      if (!detail?.tabId || typeof detail.open !== "boolean") return;
      const { tabId, open } = detail;
      setOpenAppConsoles((prev) => {
        const has = prev.has(tabId);
        if (open === has) return prev;
        const next = new Set(prev);
        if (open) next.add(tabId);
        else next.delete(tabId);
        return next;
      });
    };
    window.addEventListener("scope:app-console-state", onConsoleState);
    return () => window.removeEventListener("scope:app-console-state", onConsoleState);
  }, []);
  useEffect(
    () =>
      window.scope.onFullscreenChange((value) => {
        setOverflow(false);
        setFocus(value);
        if (!value) setFullscreenMode("edit");
      }),
    [],
  );
  useEffect(() => {
    void window.scope.setFullscreen(focus).catch(() => setError("Could not change fullscreen."));
  }, [focus]);
  const { snapshot, unread, arrivals, queueArrivals, acknowledgeArrivals, markRead } =
    useArtifactLibrary(setError);
  const remotes = useRemotes();
  const {
    workspace,
    unreadTabs,
    ready: workspaceReady,
    save: workspaceSave,
    openTab,
    addTabs,
    closeTab,
    deferTab,
    moveTabToEnd,
    moveTab,
    updateTab,
    updateState,
    updateOverlayPosition,
  } = useWorkspace(setError);
  const labels = useMemo(
    () => ({
      remoteName: (id: string) => remotes.get(id)?.name,
      platform: window.scope.platform,
    }),
    [remotes],
  );
  const retention = useTabRetention(workspaceReady, setError);
  // Moving an iframe resets its document, so panel order must be independent of tab order.
  const paneTabs = useMemo(
    () => workspace.tabs.toSorted((a, b) => a.id.localeCompare(b.id)),
    [workspace.tabs],
  );
  const [receivingArrivals, setReceivingArrivals] = useState(false);
  useEffect(() => {
    if (!workspace.selected) {
      setFocus(false);
      setFullscreenMode("edit");
    }
  }, [workspace.selected]);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const controlsButton = useRef<HTMLButtonElement>(null);
  const [pendingTabFocus, setPendingTabFocus] = useState<string | null>();
  useLayoutEffect(() => {
    if (pendingTabFocus === undefined) return;
    if (
      pendingTabFocus === workspace.selected &&
      !focus &&
      !search &&
      !settings &&
      !details &&
      !overflow
    ) {
      const target = pendingTabFocus
        ? tabButtons.current.get(pendingTabFocus)
        : controlsButton.current;
      target?.focus();
    }
    setPendingTabFocus(undefined);
  }, [pendingTabFocus, workspace.selected, focus, search, settings, details, overflow]);
  const modeSelect = useRef<HTMLButtonElement>(null);
  const escapes = useRef(new Map<string, () => boolean>());
  const artifacts = new Map(snapshot.artifacts.map((artifact) => [artifact.id, artifact]));
  const active = workspace.tabs.find((tab) => tab.id === workspace.selected);
  const activeArtifact = active ? artifacts.get(tabArtifactId(active) ?? "") : undefined;
  const windowTitle = activeArtifact?.title ?? active?.title;
  useEffect(() => {
    document.title = windowTitle ? `${windowTitle} — Scope` : "Scope";
  }, [windowTitle]);
  const html = ["html", "plan", "pull-requests", "github-workspace"].includes(
    activeArtifact?.kind ?? "",
  );
  const appInUseMode = active?.type === "app" && active.state.data.mode === "use";
  const editsInFullscreen =
    active?.type === "sketchpad" ||
    active?.type === "canvas" ||
    (active?.type === "app" && !appInUseMode);
  const viewOnlyFullscreen = html || appInUseMode;
  const hasModes = editsInFullscreen || viewOnlyFullscreen;
  const returnFocus = focus && hasModes ? modeSelect : controlsButton;
  const viewing = focus && (viewOnlyFullscreen || (editsInFullscreen && fullscreenMode !== "edit"));
  const presentation = focus && hasModes && fullscreenMode === "present";
  const trashedArtifacts = new Set(
    retention.tabs
      .filter((entry) => entry.trashedAt !== null)
      .map((entry) => tabArtifactId(entry.tab)),
  );
  const activeUnread = new Set([...unread].filter((id) => !trashedArtifacts.has(id)));
  const activeArtifacts = snapshot.artifacts.filter(
    (artifact) => !trashedArtifacts.has(artifact.id),
  );
  const activeAlwaysPermanent = active ? isAlwaysPermanentTab(active) : false;
  const activeCanTrash = active ? canTrashTab(active) : false;
  const activePermanent =
    activeAlwaysPermanent ||
    (retention.tabs.find((entry) => entry.tab.id === active?.id)?.permanent ?? false);
  useEffect(() => {
    if (focus) retention.reportVisible(workspace.selected ? [workspace.selected] : []);
  }, [focus, workspace.selected, retention.reportVisible]);
  useEffect(() => {
    if (activeArtifact) markRead(activeArtifact.id);
  }, [activeArtifact?.id, activeArtifact?.revision]);
  const [events] = useState(
    () => new TabEventRouter(() => setError("A tab could not handle an event.")),
  );
  events.update(workspace.tabs);
  useEffect(
    () =>
      events.subscribe((envelope) => {
        void workspaceSave
          .flush()
          .then(() => window.scope.publishTabEvent(envelope))
          .catch(() => setError("Could not deliver a tab event to the desktop."));
      }),
    [events, workspaceSave.flush],
  );
  useEffect(() => {
    for (const tab of workspace.tabs) {
      const artifact = artifacts.get(tabArtifactId(tab) ?? "");
      if (!artifact) continue;
      const type = pluginForArtifact(artifact).type;
      if (tab.type !== type || tab.title !== artifact.title)
        updateTab(tab.id, { type, title: artifact.title });
    }
  }, [snapshot.artifacts, workspace.tabs]);
  useEffect(() => {
    if (!workspaceReady || !retention.ready || snapshot.connection !== "connected") return;
    // A replacement publication can arrive before the old tab's close notification.
    const open = new Set(workspace.tabs.map(tabArtifactId));
    queueArrivals(activeArtifacts.filter((artifact) => !open.has(artifact.id)));
  }, [
    snapshot.artifacts,
    snapshot.connection,
    workspace.tabs,
    workspaceReady,
    retention.tabs,
    retention.ready,
  ]);
  useEffect(() => {
    if (!workspaceReady || !retention.ready || !arrivals.length || receivingArrivals) return;
    const existing = new Set(workspace.tabs.map(tabArtifactId));
    const pending = arrivals.filter(
      (artifact) => !existing.has(artifact.id) && !trashedArtifacts.has(artifact.id),
    );
    const alreadyOpen = arrivals.filter(
      (artifact) => existing.has(artifact.id) || trashedArtifacts.has(artifact.id),
    );
    if (!pending.length && !alreadyOpen.length) return;
    setReceivingArrivals(true);
    const tabs = pending.map((artifact) => {
      const plugin = pluginForArtifact(artifact);
      return {
        tab: {
          id: crypto.randomUUID(),
          groupId: workspace.groups[0].id,
          type: plugin.type,
          title: artifact.title,
          state: plugin.publication!.state(artifact),
        },
        artifactRevision: artifact.revision,
      };
    });
    void addTabs(tabs)
      .then((handled) => {
        const ids = new Set(handled.map(tabArtifactId));
        acknowledgeArrivals([
          ...alreadyOpen,
          ...pending.filter((artifact) => ids.has(artifact.id)),
        ]);
      })
      .catch(() => setError("Could not open arriving artifacts."))
      .finally(() => {
        setReceivingArrivals(false);
      });
  }, [arrivals, workspace, workspaceReady, receivingArrivals, retention.tabs, retention.ready]);
  useEffect(() => {
    tabButtons.current
      .get(workspace.selected ?? "")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [workspace.selected, workspace.tabs, focus]);

  async function activate(tab: Tab, keyboard = false, artifactRevision?: number) {
    if (
      tab.id !== workspace.selected &&
      workspace.tabs.find((entry) => entry.id === workspace.selected)?.type === "retro"
    ) {
      try {
        await flushWorkspace("save", workspace.selected ?? undefined);
      } catch {
        setError("Could not save report edits. Retry in the report before leaving.");
        return false;
      }
    }
    if (
      !(await openTab(tab, artifactRevision ?? artifacts.get(tabArtifactId(tab) ?? "")?.revision))
    )
      return false;
    const artifactId = tabArtifactId(tab);
    if (artifactId) markRead(artifactId);
    if (tab.id !== workspace.selected) setFullscreenMode("edit");
    setSearch(false);
    if (keyboard) setPendingTabFocus(tab.id);
    return true;
  }
  function select(id: string, keyboard = false) {
    const tab = workspace.tabs.find((entry) => entry.id === id);
    if (tab) void activate(tab, keyboard);
  }
  async function openBuiltinTab(type: string, title: string, state: Tab["state"]) {
    const saved =
      workspace.tabs.find((tab) => tab.type === type) ??
      retention.tabs.find((entry) => entry.tab.type === type)?.tab;
    if (
      await activate(
        saved ?? { id: crypto.randomUUID(), groupId: workspace.groups[0].id, type, title, state },
      )
    )
      setSettings(false);
  }
  const openMemoryTab = () => openBuiltinTab("memory", "Librarian", memoryTabState());
  function open(id: string) {
    const artifact = artifacts.get(id);
    if (!artifact) return;
    const plugin = pluginForArtifact(artifact);
    const existing = workspace.tabs.find((tab) => tabArtifactId(tab) === id);
    void activate(
      existing ?? {
        id: crypto.randomUUID(),
        groupId: workspace.groups[0].id,
        type: plugin.type,
        title: artifact.title,
        state: plugin.publication!.state(artifact),
      },
    );
  }
  async function close(id: string) {
    if (!retention.ready) return;
    const tab = workspace.tabs.find((entry) => entry.id === id);
    if (
      tab &&
      (isAlwaysPermanentTab(tab) || retention.tabs.find((entry) => entry.tab.id === id)?.permanent)
    ) {
      try {
        await flushWorkspace("save", id);
        const selected = await deferTab(id);
        if (workspace.selected === id) setFullscreenMode("edit");
        setPendingTabFocus(selected);
      } catch {
        setError("Could not save this tab. Try again.");
        return;
      }
      return;
    }
    await trash(id);
  }
  async function trash(id: string) {
    const tab = workspace.tabs.find((entry) => entry.id === id);
    if (tab && !canTrashTab(tab)) {
      await close(id);
      return;
    }
    if (!(await closeTab(id))) return;
    const visible = workspace.tabs.filter((tab) => !tab.hidden);
    const index = visible.findIndex((tab) => tab.id === id);
    const tabs = visible.filter((tab) => tab.id !== id);
    const selected =
      workspace.selected === id
        ? (tabs[Math.min(Math.max(0, index - 1), tabs.length - 1)]?.id ?? null)
        : workspace.selected;
    if (workspace.selected === id) setFullscreenMode("edit");
    if (!tabs.length) setFocus(false);
    setPendingTabFocus(selected);
  }
  async function restore(id: string) {
    try {
      const tab = await window.scope.restoreTab(id);
      await activate(tab, true);
      moveTabToEnd(tab.id);
    } catch {
      setError("Could not restore this tab. Try again.");
    }
  }
  function openSettings(filter = "") {
    setOverflow(false);
    setSettingsQuery(filter);
    setSettings(true);
    setDetails(false);
    setSearch(false);
  }
  function openSearch() {
    setOverflow(false);
    setSettings(false);
    setDetails(false);
    setQuery("");
    setSearch(true);
  }
  function toggleFocus() {
    setOverflow(false);
    setFullscreenMode(!focus && viewOnlyFullscreen ? "view" : "edit");
    setFocus(!focus);
  }
  useEffect(() => {
    if (focus && viewOnlyFullscreen && fullscreenMode === "edit") setFullscreenMode("view");
  }, [focus, viewOnlyFullscreen, fullscreenMode]);
  async function download() {
    if (!activeArtifact) return;
    setSearch(false);
    try {
      await window.scope.download(activeArtifact.id, activeArtifact.revision);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Download failed.");
    }
  }
  // A visible tab change must update shortcuts before another key can target the old tab.
  useLayoutEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const command = hasPrimaryModifier(event);
      if (command && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openSearch();
      } else if (command && event.key === ",") {
        event.preventDefault();
        openSettings();
      } else if (search || settings || details || overflow) return;
      else if (event.key === "Escape" && viewOnlyFullscreen && presentation) {
        event.preventDefault();
        setFullscreenMode("view");
      } else if (event.key === "Escape" && !viewOnlyFullscreen && viewing) {
        event.preventDefault();
        setFullscreenMode("edit");
      } else if (event.key === "Escape" && active && escapes.current.get(active.id)?.()) {
        event.preventDefault();
      } else if (event.key === "Escape" && focus) {
        event.preventDefault();
        toggleFocus();
      } else if (command && event.shiftKey && event.key.toLowerCase() === "f" && active) {
        event.preventDefault();
        toggleFocus();
      } else if (command && event.key.toLowerCase() === "w" && workspace.selected) {
        event.preventDefault();
        void close(workspace.selected);
      }
    };
    window.addEventListener("keydown", keyboard);
    const pane = active && document.getElementById(`pane-${active.id}`);
    const stopFrames = html && pane ? observeFrameKeyboard(pane, keyboard) : undefined;
    return () => {
      stopFrames?.();
      window.removeEventListener("keydown", keyboard);
    };
  });
  if (!workspaceReady) return <p role="status">Opening workspace…</p>;
  const content = (
    <main
      className={`workspace${focus ? " focus-mode" : ""}${presentation ? " presentation-mode" : ""}`}
    >
      {!focus && (
        <TabBar
          tabs={workspace.tabs}
          retainedTabs={retention.tabs}
          trashSummary={retention.trashSummary}
          onPermanent={retention.setPermanent}
          onRestore={restore}
          onVisible={retention.reportVisible}
          selectedId={workspace.selected}
          artifacts={artifacts}
          unread={activeUnread}
          unreadTabs={unreadTabs}
          labels={labels}
          tabButtons={tabButtons}
          controlsButton={controlsButton}
          searchOpen={search}
          overflowOpen={overflow}
          onOverflowChange={setOverflow}
          restoreOverflowFocus={!search && !settings && !details}
          onSelect={select}
          onReorder={moveTab}
          onClose={close}
          onTrash={trash}
          onSearch={openSearch}
        />
      )}
      {focus && active && (
        <FloatingOverlay
          key={active.id}
          className="focus-controls"
          label="fullscreen controls"
          position={active.overlayPositions?.fullscreen}
          onPosition={(position) => updateOverlayPosition(active.id, "fullscreen", position)}
        >
          {hasModes ? (
            <Select
              items={[
                ...(!viewOnlyFullscreen ? [{ value: "edit", label: "Edit" }] : []),
                { value: "view", label: "View" },
                { value: "present", label: "Present" },
                { value: "tabs", label: "Back to tabs" },
              ]}
              value={viewOnlyFullscreen && fullscreenMode === "edit" ? "view" : fullscreenMode}
              onValueChange={(next) => {
                if (!next) return;
                if (next === "tabs") toggleFocus();
                else setFullscreenMode(next as FullscreenMode);
              }}
            >
              <SelectTrigger
                size="sm"
                className="fullscreen-mode-select"
                ref={modeSelect}
                aria-label={
                  html
                    ? "Fullscreen HTML mode"
                    : active.type === "canvas"
                      ? "Fullscreen canvas mode"
                      : active.type === "app"
                        ? "Fullscreen app mode"
                        : "Fullscreen Sketchpad mode"
                }
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {!viewOnlyFullscreen && <SelectItem value="edit">Edit</SelectItem>}
                <SelectItem value="view">View</SelectItem>
                <SelectItem value="present">Present</SelectItem>
                <SelectItem value="tabs">Back to tabs</SelectItem>
              </SelectContent>
            </Select>
          ) : (
            <Button
              variant="secondary"
              size="icon-xs"
              ref={controlsButton}
              aria-label="Exit focus mode"
              title="Exit fullscreen · Escape"
              onClick={toggleFocus}
            >
              <Minimize2 />
            </Button>
          )}
        </FloatingOverlay>
      )}
      {presentation && active && <PresentationPointer tabId={active.id} />}
      {workspaceSave.error && (
        <div className="error-bar" role="alert">
          Could not save open tabs.
          <Button size="sm" onClick={() => void workspaceSave.flush().catch(() => {})}>
            Retry
          </Button>
        </div>
      )}
      {error && (
        <div className="error-bar" role="alert">
          {error}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss error"
            onClick={() => setError("")}
          >
            <X />
          </Button>
        </div>
      )}
      {snapshot.connection === "offline" && (
        <div className="connection-notice" role="status">
          {snapshot.error ??
            "Reconnecting to the artifact library. Open content remains available."}
        </div>
      )}
      {!focus && <UpdateNotice />}
      {!focus && <MemoryNotice />}
      <div className="workspace-content">
        {paneTabs.map((tab) => {
          const { id } = tab;
          const artifact = artifacts.get(tabArtifactId(tab) ?? "");
          return (
            <div
              className="artifact-pane"
              role="tabpanel"
              id={`pane-${id}`}
              aria-labelledby={focus ? undefined : `tab-${id}`}
              aria-label={artifact?.title ?? tab.title}
              key={id}
              hidden={id !== workspace.selected}
            >
              <div className="contents">
                <TabHost
                  tab={tab}
                  active={id === workspace.selected}
                  artifact={artifact}
                  router={events}
                  updateState={updateState}
                  updateTitle={(id, title) => updateTab(id, { title })}
                  escapes={escapes.current}
                  updateOverlayPosition={updateOverlayPosition}
                  onClose={(id) => void close(id)}
                  focus={focus && id === workspace.selected}
                  viewing={viewing && id === workspace.selected}
                />
              </div>
            </div>
          );
        })}
        {!workspace.selected && (
          <div className="artifact-pane">
            <section className="empty-state">
              <h1>Things your agents leave for you</h1>
              <p>Open an artifact to inspect it.</p>
              {activeArtifacts.length ? (
                <div className="artifact-list">
                  {activeArtifacts
                    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
                    .map((artifact) => (
                      <button key={artifact.id} onClick={() => open(artifact.id)}>
                        <span>{artifact.title}</span>
                        <small>{artifact.kind}</small>
                      </button>
                    ))}
                </div>
              ) : (
                <code>irudd-scope add report.html --title "Review"</code>
              )}
            </section>
          </div>
        )}
      </div>
      <WorkspaceSearch
        open={search}
        onOpenChange={setSearch}
        query={query}
        setQuery={setQuery}
        artifacts={activeArtifacts}
        onOpenArtifact={open}
        onOpenSettings={openSettings}
        finalFocus={settings || details ? false : returnFocus}
        actions={[
          {
            id: "personal-memory",
            title: "Librarian",
            keywords: "wiki notes knowledge graph search edit",
            icon: BookOpen,
            onSelect: () => void openMemoryTab(),
          },
          {
            id: "prompts",
            title: "Prompts",
            keywords: "prompt text image library fragments",
            icon: PencilLine,
            onSelect: () => void openBuiltinTab("prompts", "Prompts", promptsTabState()),
          },
          {
            id: "new-canvas",
            title: "New canvas",
            keywords: "canvas whiteboard board cards diagram boxes arrows",
            icon: LayoutDashboard,
            onSelect: () =>
              void activate({
                id: crypto.randomUUID(),
                groupId: workspace.groups[0].id,
                type: CANVAS_TAB_TYPE,
                title: "Untitled canvas",
                state: canvasTabState(),
              }).then((opened) => opened && setSettings(false)),
          },
          {
            id: "new-app",
            title: "New app",
            keywords: "app application prototype build tool interactive",
            icon: AppWindow,
            onSelect: () =>
              void window.scope
                .createApp({ groupId: workspace.groups[0].id })
                .then((tab) => activate(tab))
                .then((opened) => opened && setSettings(false))
                .catch(() => setError("Could not create a new app.")),
          },
          {
            id: "sketchpad",
            title: "Sketchpad",
            keywords: "draw drawing sketch whiteboard scratchpad canvas excalidraw ideas",
            icon: PencilLine,
            onSelect: () => void openBuiltinTab("sketchpad", "Sketchpad", sketchpadTabState()),
          },
          {
            id: "harnesses",
            title: "Harnesses",
            keywords:
              "coding agents codex claude code cursor grok skills mcp servers instructions versions",
            icon: Bot,
            onSelect: () => void openBuiltinTab("harnesses", "Harnesses", harnessesTabState()),
          },
          {
            id: "sessions",
            title: "Agent sessions",
            keywords:
              "t3 code threads tool calls tokens cost models failures commands audit time claude codex",
            icon: Activity,
            onSelect: () => void openBuiltinTab("sessions", "Agent sessions", sessionsTabState()),
          },
          {
            id: "settings",
            title: "Settings",
            keywords: "preferences",
            icon: Settings,
            shortcut: primaryShortcut(","),
            onSelect: () => openSettings(),
          },
          ...(active
            ? [
                {
                  id: "fullscreen",
                  title: focus ? "Exit fullscreen" : "Fullscreen",
                  keywords: "full screen focus expand",
                  icon: focus ? Minimize2 : Maximize2,
                  shortcut: primaryShortcut("Shift+F"),
                  pressed: focus,
                  onSelect: () => {
                    toggleFocus();
                    setSearch(false);
                  },
                },
              ]
            : []),
        ]}
        currentTab={
          active
            ? {
                title: activeArtifact?.title ?? active.title,
                actions: [
                  ...(activeArtifact
                    ? [
                        {
                          id: "download",
                          title: "Download",
                          keywords: "export save file",
                          icon: Download,
                          onSelect: () => void download(),
                        },
                        {
                          id: "details",
                          title: "Artifact details",
                          keywords: "info source revision",
                          icon: Info,
                          onSelect: () => {
                            setDetails(true);
                            setSearch(false);
                          },
                        },
                      ]
                    : []),
                  ...appModeAction(
                    active,
                    openAppConsoles.has(active.id),
                    viewing,
                    (id, nextState) => updateState(id, nextState),
                    () => setSearch(false),
                  ),
                  ...(!activeAlwaysPermanent
                    ? [
                        {
                          id: "permanent",
                          title: activePermanent ? "Make temporary" : "Keep permanently",
                          keywords: "retention bookmark permanent temporary",
                          icon: Bolt,
                          pressed: activePermanent,
                          onSelect: () => void retention.setPermanent(active.id, !activePermanent),
                        },
                      ]
                    : []),
                  {
                    id: "close",
                    title: activeCanTrash ? "Move to Trashcan" : "Close tab",
                    keywords: activeCanTrash ? "close trash delete remove" : "close hide built-in",
                    icon: activeCanTrash ? Trash2 : X,
                    shortcut:
                      !activeCanTrash || !activePermanent ? primaryShortcut("W") : undefined,
                    onSelect: () => {
                      setSearch(false);
                      void trash(active.id);
                    },
                  },
                ],
              }
            : undefined
        }
      />
      <Dialog open={settings} onOpenChange={setSettings}>
        <SettingsDialog finalFocus={search ? false : returnFocus}>
          <SettingsViewPanel
            key={settingsQuery}
            initialQuery={settingsQuery}
            onSettingsChange={setPreferences}
          />
        </SettingsDialog>
      </Dialog>
      <Dialog open={details} onOpenChange={setDetails}>
        <DialogContent finalFocus={search ? false : returnFocus}>
          <DialogHeader>
            <DialogTitle>{activeArtifact?.title ?? "Artifact"}</DialogTitle>
          </DialogHeader>
          {activeArtifact && (
            <dl className="artifact-details">
              <dt>Kind</dt>
              <dd>{activeArtifact.kind}</dd>
              <dt>ID</dt>
              <dd>{activeArtifact.id}</dd>
              {activeArtifact.name && (
                <>
                  <dt>Name</dt>
                  <dd>{activeArtifact.name}</dd>
                </>
              )}
              <dt>Revision</dt>
              <dd>{activeArtifact.revision}</dd>
              <dt>Updated</dt>
              <dd>{new Date(activeArtifact.updatedAt).toLocaleString()}</dd>
              {Object.entries(activeArtifact.source ?? {}).map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
        </DialogContent>
      </Dialog>
    </main>
  );
  return (
    <SettingsContext.Provider value={{ settings: preferences, openSettings }}>
      <WorkspaceNavigationContext.Provider
        value={{
          openMemoryTab,
          openSavedTab: async (id) => {
            const saved = retention.tabs.find((entry) => entry.tab.id === id);
            if (!saved) throw new Error("This saved report is no longer available.");
            const tab = saved.trashedAt === null ? saved.tab : await window.scope.restoreTab(id);
            if (!(await activate(tab)))
              throw new Error("Could not open this saved report. Retry after saving your edits.");
            setSettings(false);
          },
          openCreatedTab: async (tab) => {
            if (!(await activate(tab))) throw new Error("Could not open the new tab.");
            setSettings(false);
          },
        }}
      >
        {content}
      </WorkspaceNavigationContext.Provider>
    </SettingsContext.Provider>
  );
}
