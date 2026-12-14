import {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { Artifact } from "@irudd-scope/protocol";
import type { TabCommand } from "../plugins/api.ts";
import type { OverlayName, OverlayPosition, Tab, TabState } from "./contract.ts";
import type { TabEventRouter } from "./events.ts";
import { beforeClose } from "./persistence.ts";
import { findPlugin } from "../plugins/registry.renderer.ts";
import { validateTabState } from "../plugins/registry.ts";

class TabErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed)
      return (
        <p role="alert" className="empty-state">
          Could not open this tab. Its saved data is still available. Restart Scope to retry.
        </p>
      );
    return this.props.children;
  }
}

export function TabHost({
  tab,
  router,
  updateState,
  updateTitle,
  updateOverlayPosition,
  updateTabCommands,
  escapes,
  active,
  onClose,
  ...display
}: {
  tab: Tab;
  router: TabEventRouter;
  updateState: (id: string, state: TabState) => void;
  updateTitle: (id: string, title: string) => void;
  updateOverlayPosition: (
    id: string,
    name: OverlayName,
    position: OverlayPosition | undefined,
  ) => void;
  updateTabCommands: (id: string, commands: readonly TabCommand[]) => void;
  /** Escape handlers by tab ID; the workspace calls the selected tab's. */
  escapes: Map<string, () => boolean>;
  active: boolean;
  onClose: (id: string) => void;
  artifact?: Artifact;
  focus: boolean;
  viewing: boolean;
}) {
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  const events = useMemo(() => router.forTab(tab.id), [router, tab.id, tab.groupId]);
  const setTabCommands = useCallback(
    (commands: readonly TabCommand[]) => updateTabCommands(tab.id, commands),
    [updateTabCommands, tab.id],
  );
  const [saves] = useState(() => new Set<() => void>());
  useEffect(
    () => () => {
      updateTabCommands(tab.id, []);
      events.dispose();
      for (const remove of saves) remove();
      saves.clear();
    },
    [events, saves, updateTabCommands, tab.id],
  );
  const plugin = findPlugin(tab.type);
  if (
    ["file", "retro", "sketchpad", "folder", "canvas", "app"].includes(tab.type) &&
    !active &&
    !visited
  )
    return null;
  if (!plugin)
    return (
      <p role="status" className="empty-state">
        This tab type is unavailable. Its saved data is still available.
      </p>
    );
  try {
    validateTabState(tab);
  } catch {
    return (
      <p role="alert" className="empty-state">
        This tab's saved state cannot be opened by this version of Scope.
      </p>
    );
  }
  const View = plugin.View;
  return (
    <TabErrorBoundary key={tab.type}>
      <Suspense
        fallback={
          <p className="empty-state" role="status">
            Opening tab…
          </p>
        }
      >
        <View
          tab={tab}
          active={active}
          {...display}
          context={{
            tabId: tab.id,
            groupId: tab.groupId,
            events,
            updateState: (state) => updateState(tab.id, state),
            rename: (title) => updateTitle(tab.id, title),
            close: () => onClose(tab.id),
            onEscape: (handler) => {
              escapes.set(tab.id, handler);
              return () => {
                if (escapes.get(tab.id) === handler) escapes.delete(tab.id);
              };
            },
            setTabCommands,
            updateOverlayPosition: (name, position) =>
              updateOverlayPosition(tab.id, name, position),
            onBeforeClose: (save) => {
              const remove = beforeClose(save, tab.id);
              saves.add(remove);
              return () => {
                remove();
                saves.delete(remove);
              };
            },
          }}
        />
      </Suspense>
    </TabErrorBoundary>
  );
}
