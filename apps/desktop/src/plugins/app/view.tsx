import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { Pencil, ShieldAlert, Square, X } from "lucide-react";
import { Schema } from "effect";
import { ContentWindow } from "../../capabilities/content-window.tsx";
import type {
  AppDriveActiveState,
  AppLiveDriveTraceEntry,
  PendingDriveConfirmation,
} from "../../capabilities/contract.ts";
import type { CardContent, CanvasWriteResult } from "../../canvas-records/contract.ts";
import { useCanvas } from "../../canvas-records/use-records.ts";
import {
  CHAT_PANEL_DEFAULT_WIDTH,
  CHAT_PANEL_MAX_WIDTH,
  CHAT_PANEL_MIN_WIDTH,
  type ChatPanelState,
} from "../../card-chat/contract.ts";
import { useChatPanel } from "../../card-chat/panel-state.ts";
import {
  clampChatWidth,
  isPlainHomeKey,
  measureChatWidth,
  MIN_EDITOR_WIDTH,
} from "../../card-chat/resizable.ts";
import { ChatSlot } from "../../card-chat/slot.tsx";
import { assemblePrototypeHtml, prototypeParts, startScreen } from "../../prototype/assemble.ts";
import type { PrototypeViewport } from "../../prototype/contract.ts";
import {
  PROTOTYPE_ASSETS,
  PROTOTYPE_FRAME_POLICY,
  PROTOTYPE_SANDBOX,
} from "../../prototype/frame.ts";
import { contentKey, useFrameReports, VIEWPORTS } from "../../prototype/frame-controls.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../renderer/components/ui/alert-dialog.tsx";
import { Button } from "../../renderer/components/ui/button.tsx";
import {
  createResizableController,
  Resizable,
  ResizableHandle,
  ResizablePanel,
} from "../../renderer/components/ui/resizable.tsx";
import { SettingsContext } from "../../renderer/settings-context.tsx";
import type { Tab } from "../../workspace/contract.ts";
import type { TabContext } from "../api.ts";
import { AppTabState, type AppMode } from "./contract.ts";
import { AppCapabilitiesPopover } from "./capabilities-popover.tsx";
import { AppDebugConsole } from "./debug-console.tsx";
import {
  formatActorLabel,
  type AppRuntimeError,
  type AppUiSnapshotItem,
} from "./debug-console-model.ts";
import {
  appFrameName,
  grantBooleanMap,
  useAppCapabilitiesHost,
  type AppFloatingWindow,
} from "./frame-host.ts";
import { AppToolbar } from "./toolbar.tsx";
import "./style.css";

const EMPTY_CONTENT: CardContent = {};

function decodeAppState(tab: Tab): AppTabState {
  return Schema.decodeUnknownSync(AppTabState)(tab.state);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

function handleUndoShortcut(
  event: KeyboardEvent,
  enabled: boolean,
  step: (direction: "undo" | "redo") => void,
) {
  if (!enabled || event.defaultPrevented || isEditableElement(event.target)) return;
  const command = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  if (command && (key === "z" || key === "y")) {
    event.preventDefault();
    step(key === "y" || event.shiftKey ? "redo" : "undo");
  }
}

function AppFloatingWindowView({
  win,
  content,
  capabilities,
  onAttach,
  onFocus,
  onCloseWindow,
}: {
  win: AppFloatingWindow;
  content: CardContent;
  capabilities: Record<string, boolean>;
  onAttach: (id: string, element: HTMLIFrameElement | null) => void;
  onFocus: (id: string) => void;
  onCloseWindow: (id: string) => void;
}) {
  // Capture latest grants for remounts; grant-only changes push via postMessage without reloading.
  const initialGrantsRef = useRef(capabilities);
  initialGrantsRef.current = capabilities;
  // Remount the sandboxed iframe when content changes instead of swapping srcDoc in place.
  const frameKey = `${win.id}:${contentKey(content)}`;
  const srcDoc = useMemo(
    () =>
      assemblePrototypeHtml(content, {
        assetBaseUrl: PROTOTYPE_ASSETS,
        activeScreen: win.screen,
        channel: win.channel,
        preview: false,
        windowContext: { id: win.id, openerId: win.openerId, context: win.context },
        capabilities: initialGrantsRef.current,
      }),
    [content, win.screen, win.channel, win.id, win.openerId, win.context],
  );
  const attach = useCallback(
    (element: HTMLIFrameElement | null) => onAttach(win.id, element),
    [onAttach, win.id],
  );
  const onActivate = useCallback(() => onFocus(win.id), [onFocus, win.id]);
  const onClose = useCallback(() => onCloseWindow(win.id), [onCloseWindow, win.id]);
  return (
    <ContentWindow
      title={win.title}
      srcDoc={srcDoc}
      frameName={win.frameName}
      frameKey={frameKey}
      sandbox={PROTOTYPE_SANDBOX}
      csp={PROTOTYPE_FRAME_POLICY}
      zIndex={win.z}
      attach={attach}
      onActivate={onActivate}
      onClose={onClose}
      label="app window"
    />
  );
}

function AppStage({
  tabId,
  cardId,
  title,
  frameKey,
  frameName,
  frame,
  srcDoc,
  content,
  capabilityFlags,
  floatingWindows,
  linkToast,
  hasScreens,
  editing,
  viewing,
  activeViewport,
  currentScreen,
  consoleOpen,
  runtimeErrors,
  activeDrive,
  driveConfirmation,
  driveTrace,
  driveCompleteVersion,
  mainFrameReadyVersion,
  chatOpen,
  chatPanel,
  onMainFrameLoad,
  onAttachWindow,
  onFocusWindow,
  onCloseWindow,
  onDismissLinkToast,
  onClearErrors,
  onStopDrive,
  onResolveDriveConfirmation,
  onClearDriveTrace,
  onRequestSnapshot,
  onCloseConsole,
  onSaveChatPanel,
  onEnterEdit,
}: {
  tabId: string;
  cardId: string;
  title: string;
  frameKey: string;
  frameName: string;
  frame: RefObject<HTMLIFrameElement | null>;
  srcDoc: string;
  content: CardContent;
  capabilityFlags: Record<string, boolean>;
  floatingWindows: readonly AppFloatingWindow[];
  linkToast: string;
  hasScreens: boolean;
  editing: boolean;
  viewing: boolean;
  activeViewport: PrototypeViewport;
  currentScreen: string | undefined;
  consoleOpen: boolean;
  runtimeErrors: readonly AppRuntimeError[];
  activeDrive: AppDriveActiveState | null;
  driveConfirmation: PendingDriveConfirmation | null;
  driveTrace: readonly AppLiveDriveTraceEntry[];
  driveCompleteVersion: number;
  mainFrameReadyVersion: number;
  chatOpen: boolean;
  chatPanel: ChatPanelState;
  onMainFrameLoad: () => void;
  onAttachWindow: (id: string, element: HTMLIFrameElement | null) => void;
  onFocusWindow: (id: string) => void;
  onCloseWindow: (id: string) => void;
  onDismissLinkToast: () => void;
  onClearErrors: () => void;
  onStopDrive: () => void;
  onResolveDriveConfirmation: (id: string, allow: boolean) => void;
  onClearDriveTrace: () => void;
  onRequestSnapshot: () => Promise<AppUiSnapshotItem[]>;
  onCloseConsole: () => void;
  onSaveChatPanel: (panel: ChatPanelState) => void;
  onEnterEdit: () => void;
}) {
  const [resizable] = useState(createResizableController);
  const [consoleResizable] = useState(createResizableController);
  const bodyRef = useRef<HTMLDivElement>(null);
  const chatStateRef = useRef({ open: chatOpen, panel: chatPanel });
  chatStateRef.current = { open: chatOpen, panel: chatPanel };
  const { size } = VIEWPORTS[activeViewport];
  const showConsole = consoleOpen && !viewing;

  useEffect(() => {
    if (!chatOpen) return;
    resizable.resize("chat", `${chatPanel.width}px`);
  }, [chatOpen, chatPanel.width, resizable]);

  return (
    <Resizable
      ref={bodyRef}
      controller={resizable}
      orientation="horizontal"
      step={2}
      largeStep={6}
      className="app-workspace"
      render={(props, state) => (
        <div {...props} data-resizing={chatOpen && state.dragging ? "true" : undefined} />
      )}
      onLayoutCommit={(layout, details) => {
        const latest = chatStateRef.current;
        if (!latest.open || details.reason === "resize" || details.reason === "imperative") return;
        const width = measureChatWidth(bodyRef.current, layout, latest.panel.width);
        if (width !== null && width !== latest.panel.width) {
          onSaveChatPanel({ ...latest.panel, width });
        }
      }}
    >
      <ResizablePanel id="app" minSize={`${MIN_EDITOR_WIDTH}px`} className="app-stage-panel">
        <Resizable
          controller={consoleResizable}
          orientation="vertical"
          step={2}
          largeStep={6}
          className="app-stage-split"
          render={(props, state) => (
            <div {...props} data-resizing={showConsole && state.dragging ? "true" : undefined} />
          )}
        >
          <ResizablePanel id="app-stage-top" minSize="25%" className="app-stage-top">
            {activeDrive && (
              <div
                className="app-drive-banner"
                role="status"
                aria-live="polite"
                data-testid="app-live-drive-banner"
              >
                <div className="app-drive-banner-main">
                  <span className="app-drive-banner-dot" aria-hidden="true" />
                  <strong className="app-drive-banner-title">Agent is driving this app</strong>
                  <span className="app-drive-banner-detail fm-mono">
                    {formatActorLabel(activeDrive.actor)} · {activeDrive.tool}
                    {activeDrive.windowId !== "main" ? ` (${activeDrive.windowId})` : ""}
                  </span>
                  <Button
                    size="xs"
                    variant="destructive"
                    className="app-drive-stop-btn"
                    aria-label="Stop agent drive"
                    data-testid="app-live-drive-stop"
                    onClick={onStopDrive}
                  >
                    <Square aria-hidden="true" /> Stop
                  </Button>
                </div>
                {driveConfirmation && (
                  <div
                    className="app-drive-confirm"
                    role="region"
                    aria-label="Confirm agent action"
                    data-testid="app-drive-confirm-prompt"
                  >
                    <div className="app-drive-confirm-copy">
                      <ShieldAlert size={14} aria-hidden="true" />
                      <span>
                        <strong>Confirmation required:</strong> {driveConfirmation.confirm}
                      </span>
                      {(driveConfirmation.label || driveConfirmation.ref) && (
                        <span className="app-drive-confirm-target fm-mono">
                          {driveConfirmation.action} →{" "}
                          {driveConfirmation.label ?? driveConfirmation.ref}
                        </span>
                      )}
                    </div>
                    <div className="app-drive-confirm-actions">
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="app-drive-confirm-deny"
                        onClick={() => onResolveDriveConfirmation(driveConfirmation.id, false)}
                      >
                        Deny
                      </Button>
                      <Button
                        size="xs"
                        variant="default"
                        data-testid="app-drive-confirm-allow"
                        onClick={() => onResolveDriveConfirmation(driveConfirmation.id, true)}
                      >
                        Allow
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
            <div
              className={`app-stage${size ? " app-stage-framed" : ""}`}
              data-viewport={activeViewport}
            >
              <div
                className="app-viewport"
                style={size ? { width: size[0], height: size[1] } : undefined}
              >
                <iframe
                  key={frameKey}
                  ref={frame}
                  name={frameName}
                  className="prototype-frame"
                  title={title}
                  sandbox={PROTOTYPE_SANDBOX}
                  {...{ csp: PROTOTYPE_FRAME_POLICY }}
                  srcDoc={srcDoc}
                  onLoad={onMainFrameLoad}
                  style={size ? { width: size[0], height: size[1] } : undefined}
                />
              </div>
              {!hasScreens && (
                <p className="prototype-empty content-notice" role="status">
                  {editing
                    ? "This app has no screens yet."
                    : "This app has no screens yet. Switch to Edit to build it."}
                </p>
              )}
            </div>
            {floatingWindows.map((win) => (
              <AppFloatingWindowView
                key={win.id}
                win={win}
                content={content}
                capabilities={capabilityFlags}
                onAttach={onAttachWindow}
                onFocus={onFocusWindow}
                onCloseWindow={onCloseWindow}
              />
            ))}
            {linkToast && (
              <div className="app-link-toast" role="status" aria-live="polite">
                <span className="app-link-toast-text">{linkToast}</span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Dismiss link notice"
                  onClick={onDismissLinkToast}
                >
                  <X />
                </Button>
              </div>
            )}
            {!editing && !viewing && (
              <div className="app-use-controls">
                <Button
                  size="xs"
                  variant="secondary"
                  className="app-edit-trigger"
                  aria-label="Edit app"
                  title="Edit app"
                  onClick={onEnterEdit}
                >
                  <Pencil aria-hidden="true" /> Edit
                </Button>
              </div>
            )}
          </ResizablePanel>
          {showConsole && (
            <>
              <ResizableHandle className="app-console-resizer" aria-label="Resize Debug Console" />
              <ResizablePanel
                id="app-console"
                className="app-console-panel-host"
                defaultSize="280px"
                minSize="160px"
                maxSize="65%"
              >
                <AppDebugConsole
                  tabId={tabId}
                  vfsGranted={Boolean(capabilityFlags.vfs)}
                  currentScreen={currentScreen}
                  frameKey={frameKey}
                  frameReadyVersion={mainFrameReadyVersion}
                  driveCompleteVersion={driveCompleteVersion}
                  errors={runtimeErrors}
                  driveTrace={driveTrace}
                  onClearErrors={onClearErrors}
                  onClearDriveTrace={onClearDriveTrace}
                  onRequestSnapshot={onRequestSnapshot}
                  onClose={onCloseConsole}
                />
              </ResizablePanel>
            </>
          )}
        </Resizable>
      </ResizablePanel>
      {chatOpen && (
        <>
          <ResizableHandle
            className="app-chat-resizer"
            aria-label="Resize chat panel"
            onKeyDownCapture={(event) => {
              if (!isPlainHomeKey(event)) return;
              event.preventDefault();
              event.stopPropagation();
              const width = clampChatWidth(
                CHAT_PANEL_DEFAULT_WIDTH,
                bodyRef.current?.getBoundingClientRect().width || 1200,
              );
              resizable.resize("chat", `${width}px`);
              onSaveChatPanel({ ...chatPanel, width });
            }}
          />
          <ResizablePanel
            id="chat"
            className="app-chat-panel"
            defaultSize={`${chatPanel.width}px`}
            minSize={`${CHAT_PANEL_MIN_WIDTH}px`}
            maxSize={`${CHAT_PANEL_MAX_WIDTH}px`}
          >
            <ChatSlot tabId={tabId} cardId={cardId} width={chatPanel.width} />
          </ResizablePanel>
        </>
      )}
    </Resizable>
  );
}

/**
 * Standalone permanent app tab running sandboxed prototype records in Use or Edit mode.
 * Escape is reserved for the app's own dialogs and menus and never leaves Edit mode.
 */
export function AppView({
  tab,
  context,
  active,
  viewing,
}: {
  tab: Tab;
  context: TabContext;
  active: boolean;
  viewing: boolean;
}) {
  const appState = decodeAppState(tab);
  const { cardId, mode } = appState.data;
  const editing = mode === "edit" && !viewing;
  const [notice, setNotice] = useState("");
  const records = useCanvas(context.tabId, setNotice);
  const content = records.snapshot?.cards[cardId]?.content ?? EMPTY_CONTENT;
  const parts = useMemo(() => prototypeParts(content), [content]);

  const [viewport, setViewport] = useState<PrototypeViewport>(
    appState.data.viewport ?? parts.meta.viewport,
  );
  const [reloads, setReloads] = useState(0);
  const [screen, setScreen] = useState<string>();
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const pendingCapabilitiesOpen = useRef(false);
  const shownScreen = useRef<string>(undefined);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const onOpenCapabilities = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId !== context.tabId) return;
      if (viewing) {
        pendingCapabilitiesOpen.current = false;
        return;
      }
      if (editing) setCapabilitiesOpen(true);
      else pendingCapabilitiesOpen.current = true;
    };
    const onToggleConsole = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string; open?: boolean }>).detail;
      if (detail?.tabId !== context.tabId || viewing) return;
      setConsoleOpen((prev) => (typeof detail.open === "boolean" ? detail.open : !prev));
    };
    window.addEventListener("scope:app-open-capabilities", onOpenCapabilities);
    window.addEventListener("scope:app-toggle-console", onToggleConsole);
    return () => {
      window.removeEventListener("scope:app-open-capabilities", onOpenCapabilities);
      window.removeEventListener("scope:app-toggle-console", onToggleConsole);
    };
  }, [context.tabId, editing, viewing]);

  useEffect(() => {
    if (viewing) setConsoleOpen(false);
  }, [viewing]);

  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent("scope:app-console-state", {
        detail: { tabId: context.tabId, open: consoleOpen && !viewing },
      }),
    );
  }, [context.tabId, consoleOpen, viewing]);

  useEffect(
    () => () => {
      window.dispatchEvent(
        new CustomEvent("scope:app-console-state", {
          detail: { tabId: context.tabId, open: false },
        }),
      );
    },
    [context.tabId],
  );

  useEffect(() => {
    if (!editing) {
      setCapabilitiesOpen(false);
      if (viewing) pendingCapabilitiesOpen.current = false;
      return;
    }
    if (pendingCapabilitiesOpen.current) {
      pendingCapabilitiesOpen.current = false;
      setCapabilitiesOpen(true);
    }
  }, [editing, viewing]);

  const show = useCallback((name: string) => {
    shownScreen.current = name;
    setScreen(name);
  }, []);

  useEffect(() => {
    if (!appState.data.viewport) setViewport(parts.meta.viewport);
  }, [parts.meta.viewport, appState.data.viewport]);

  // Remount the sandboxed frame whenever the saved records change or the person reloads;
  // updating srcDoc in place on a sandboxed iframe leaves Chromium's layout uninitialized.
  const frameKey = `${reloads}:${contentKey(content)}`;
  const initialGrantsRef = useRef<Record<string, boolean>>(grantBooleanMap(null));
  const { srcDoc, channel } = useMemo(() => {
    const channel = crypto.randomUUID();
    return {
      channel,
      srcDoc: assemblePrototypeHtml(content, {
        assetBaseUrl: PROTOTYPE_ASSETS,
        activeScreen: shownScreen.current,
        channel,
        preview: false,
        capabilities: initialGrantsRef.current,
      }),
    };
  }, [content, reloads]);

  const capabilitiesHost = useAppCapabilitiesHost({
    tabId: context.tabId,
    mainFrame: frame,
    mainChannel: channel,
  });
  const capabilityFlags = useMemo(
    () => grantBooleanMap(capabilitiesHost.snapshot),
    [capabilitiesHost.snapshot],
  );
  initialGrantsRef.current = capabilityFlags;
  const mainFrameName = appFrameName(context.tabId, channel);

  const githubWorkspaceEnabled = Boolean(
    capabilitiesHost.snapshot?.grants["github-workspace"]?.enabled,
  );
  useEffect(() => {
    const isActive = active && !tab.hidden;
    void window.scope.setAppTabActive?.({ tabId: context.tabId, active: isActive }).catch(() => {});
    return () => {
      if (isActive) {
        void window.scope
          .setAppTabActive?.({ tabId: context.tabId, active: false })
          .catch(() => {});
      }
    };
  }, [active, tab.hidden, context.tabId]);

  useEffect(() => {
    if (!githubWorkspaceEnabled) return;
    const isActive = active && !tab.hidden;
    void window.scope
      .githubWorkspaceInterest?.({ tabId: context.tabId, active: isActive })
      .catch(() => {});
    return () => {
      void window.scope
        .githubWorkspaceInterest?.({ tabId: context.tabId, active: false })
        .catch(() => {});
    };
  }, [githubWorkspaceEnabled, active, tab.hidden, context.tabId]);

  const reports = useFrameReports(frame, channel, show);
  const clearAllErrors = useCallback(() => {
    reports.clear();
    capabilitiesHost.clearRuntimeErrors();
  }, [reports.clear, capabilitiesHost.clearRuntimeErrors]);
  useEffect(() => {
    reports.restart();
    capabilitiesHost.clearRuntimeErrors();
  }, [frameKey]);
  const currentScreenName = startScreen(parts, screen);

  const setMode = useCallback(
    (next: AppMode) => {
      if (next !== mode)
        context.updateState({ version: 1, data: { ...appState.data, mode: next } });
    },
    [mode, context, appState.data],
  );
  const setViewportChoice = useCallback(
    (next: PrototypeViewport) => {
      setViewport(next);
      context.updateState({ version: 1, data: { ...appState.data, viewport: next } });
    },
    [context, appState.data],
  );
  const navigate = useCallback(
    (name: string) => {
      if (reports.ready.current) {
        frame.current?.contentWindow?.postMessage(
          { type: "prototype:screen", id: crypto.randomUUID(), input: name, channel },
          "*",
        );
        return;
      }
      show(name);
      setReloads((count) => count + 1);
    },
    [reports.ready, channel, show],
  );
  const step = useCallback(
    (direction: "undo" | "redo") => {
      void records.step({ card: cardId }, direction).then((result: CanvasWriteResult) => {
        if (result.ok && result.kept.length) setNotice("Kept newer changes as they are now.");
      });
    },
    [records.step, cardId],
  );

  useEffect(() => context.onBeforeClose(() => records.flush()), [context, records.flush]);

  // Leaving Edit mode or hiding the app tab stops its chat program; switching to another tab
  // or previewing fullscreen View/Present hides the panel without stopping a running turn.
  const openChatCard = mode === "edit" && !tab.hidden ? cardId : null;
  const shownChatCard = useRef(openChatCard);
  useEffect(() => {
    const before = shownChatCard.current;
    shownChatCard.current = openChatCard;
    if (before && before !== openChatCard) {
      void window.scope
        .chatLayout({
          target: { tabId: context.tabId, cardId: before },
          bounds: null,
          closed: true,
        })
        .catch(() => {});
    }
  }, [openChatCard, context.tabId]);

  const chatEnabled = Boolean(
    useContext(SettingsContext)?.settings?.cardChatEnabled && editing && active && !tab.hidden,
  );
  const { panel: chatPanel, save: saveChatPanel } = useChatPanel();
  const chatOpen = chatEnabled && !chatPanel.hidden;

  if (!records.snapshot) {
    return (
      <div className="content-notice" role={records.loadError ? "alert" : "status"}>
        {records.loadError ? (
          <>
            <span>Could not open this app.</span>
            <Button size="sm" onClick={() => void records.reload()}>
              Retry
            </Button>
          </>
        ) : (
          "Opening app…"
        )}
      </div>
    );
  }

  return (
    <div
      className={`app-view app-view-${editing ? "edit" : "use"}`}
      data-mode={editing ? "edit" : "use"}
      onKeyDown={(event) => handleUndoShortcut(event, editing && active, step)}
    >
      {editing && (
        <AppToolbar
          name={tab.title}
          mode={mode}
          parts={parts}
          currentScreen={currentScreenName}
          viewport={viewport}
          history={records.snapshot.history[cardId]}
          errors={capabilitiesHost.runtimeErrors.map((err) => err.message)}
          chatEnabled={chatEnabled}
          chatOpen={chatOpen}
          consoleOpen={consoleOpen}
          capabilitiesControl={
            <AppCapabilitiesPopover
              tabId={context.tabId}
              snapshot={capabilitiesHost.snapshot}
              requested={parts.meta.capabilities}
              open={capabilitiesOpen}
              onOpenChange={setCapabilitiesOpen}
              onSnapshot={capabilitiesHost.applySnapshot}
            />
          }
          onRename={context.rename}
          onModeChange={setMode}
          onStep={step}
          onNavigate={navigate}
          onViewportChange={setViewportChoice}
          onReload={() => setReloads((count) => count + 1)}
          onClearErrors={clearAllErrors}
          onConsoleOpenChange={setConsoleOpen}
          onChatOpenChange={(nextOpen) => saveChatPanel({ ...chatPanel, hidden: !nextOpen })}
        />
      )}
      {notice && (
        <div className="content-notice" role="status">
          <span>{notice}</span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Dismiss app notice"
            onClick={() => setNotice("")}
          >
            <X />
          </Button>
        </div>
      )}
      <AppStage
        tabId={context.tabId}
        cardId={cardId}
        title={tab.title}
        frameKey={frameKey}
        frameName={mainFrameName}
        frame={frame}
        srcDoc={srcDoc}
        content={content}
        capabilityFlags={capabilityFlags}
        floatingWindows={capabilitiesHost.windows}
        linkToast={capabilitiesHost.linkToast}
        hasScreens={parts.screens.length > 0}
        editing={editing}
        viewing={viewing}
        activeViewport={editing ? viewport : "fit"}
        currentScreen={currentScreenName}
        consoleOpen={consoleOpen}
        runtimeErrors={capabilitiesHost.runtimeErrors}
        activeDrive={capabilitiesHost.activeDrive}
        driveConfirmation={capabilitiesHost.driveConfirmation}
        driveTrace={capabilitiesHost.driveTrace}
        driveCompleteVersion={capabilitiesHost.driveCompleteVersion}
        mainFrameReadyVersion={capabilitiesHost.mainFrameReadyVersion}
        chatOpen={chatOpen}
        chatPanel={chatPanel}
        onMainFrameLoad={capabilitiesHost.onMainFrameLoad}
        onAttachWindow={capabilitiesHost.attachWindowFrame}
        onFocusWindow={capabilitiesHost.focusWindow}
        onCloseWindow={capabilitiesHost.closeWindow}
        onDismissLinkToast={capabilitiesHost.dismissLinkToast}
        onClearErrors={clearAllErrors}
        onStopDrive={capabilitiesHost.stopDrive}
        onResolveDriveConfirmation={capabilitiesHost.resolveDriveConfirmation}
        onClearDriveTrace={capabilitiesHost.clearDriveTrace}
        onRequestSnapshot={capabilitiesHost.requestSnapshot}
        onCloseConsole={() => setConsoleOpen(false)}
        onSaveChatPanel={saveChatPanel}
        onEnterEdit={() => setMode("edit")}
      />
      <AlertDialog
        open={capabilitiesHost.confirmation !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && capabilitiesHost.confirmation) {
            void capabilitiesHost.resolveConfirmation(capabilitiesHost.confirmation.token, false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Open external link?</AlertDialogTitle>
            <AlertDialogDescription>
              An active agent turn in this app requested to open an external URL in your browser.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {capabilitiesHost.confirmation && (
            <p className="app-confirm-url">{capabilitiesHost.confirmation.url}</p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel
              onClick={() => {
                if (capabilitiesHost.confirmation) {
                  void capabilitiesHost.resolveConfirmation(
                    capabilitiesHost.confirmation.token,
                    false,
                  );
                }
              }}
            >
              Deny
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (capabilitiesHost.confirmation) {
                  void capabilitiesHost.resolveConfirmation(
                    capabilitiesHost.confirmation.token,
                    true,
                  );
                }
              }}
            >
              Allow
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
