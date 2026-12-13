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
import { OctagonAlert, Pencil, Play, Shield, ShieldAlert, Square, Terminal, X } from "lucide-react";
import { Schema } from "effect";
import { ContentWindow } from "../../capabilities/content-window.tsx";
import type {
  AppDriveActiveState,
  AppLiveDriveTraceEntry,
  PendingDriveConfirmation,
} from "../../capabilities/contract.ts";
import {
  formatLinkPreviewHost,
  inspectExternalLinkUrl,
  stripBidiControlChars,
} from "../../capabilities/external-links-config.ts";
import type {
  AppCheckpointSummary,
  AppMigrationStatus,
  MigrationApplyResult,
  MigrationDryRunResult,
} from "../../capabilities/migrations/contract.ts";
import type { CardContent, CanvasWriteResult } from "../../canvas-records/contract.ts";
import { useCanvas } from "../../canvas-records/use-records.ts";
import {
  CHAT_PANEL_DEFAULT_WIDTH,
  CHAT_PANEL_MAX_WIDTH,
  CHAT_PANEL_MIN_WIDTH,
  MAX_MESSAGE,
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
import { checkAppApiCompatibility, type PrototypeViewport } from "../../prototype/contract.ts";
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
import { Working } from "../../renderer/components/ui/working.tsx";
import {
  createResizableController,
  Resizable,
  ResizableHandle,
  ResizablePanel,
} from "../../renderer/components/ui/resizable.tsx";
import { SettingsContext } from "../../renderer/settings-context.tsx";
import type { Tab } from "../../workspace/contract.ts";
import type { TabCommand, TabContext } from "../api.ts";
import { AppTabState, type AppMode } from "./contract.ts";
import { AppCapabilitiesPopover } from "./capabilities-popover.tsx";
import { AppDebugConsole, type DebugConsoleSection } from "./debug-console.tsx";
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
  type AppLinkPreview,
} from "./frame-host.ts";
import { appIpc, hasAppBridge } from "./ipc-client.ts";
import { AppMigrationBanners } from "./migration-banner.tsx";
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

export function AppLinkPreviewPill({ preview }: { preview: AppLinkPreview }) {
  const displayHost = formatLinkPreviewHost(preview.host);
  return (
    <div
      className="app-link-preview"
      data-testid="app-link-preview"
      data-outside-allowlist={preview.outsideAllowlist ? "true" : undefined}
      aria-live="polite"
    >
      <span className="app-link-preview-origin fm-mono" data-testid="app-link-preview-origin">
        <span className="app-link-preview-scheme">{preview.scheme}</span>
        <span className="app-link-preview-host" data-testid="app-link-preview-host">
          <bdi dir="ltr">{displayHost}</bdi>
        </span>
      </span>
      {preview.pathAndQuery && preview.pathAndQuery !== "/" && (
        <span className="app-link-preview-path fm-mono" data-testid="app-link-preview-path">
          {preview.pathAndQuery}
        </span>
      )}
      {preview.outsideAllowlist && (
        <span className="app-link-preview-badge" data-testid="app-link-preview-badge">
          Outside allowlist
        </span>
      )}
    </div>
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
  linkPreview,
  hasScreens,
  editing,
  viewing,
  activeViewport,
  currentScreen,
  consoleOpen,
  requestedConsoleSection,
  migrationStatus,
  migrationCheckError,
  apiUnsupported,
  codeApi,
  dryRunResult,
  migrationFailure,
  migrationBusy,
  safeReadOnly,
  canRedo,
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
  onRetryMigrationStatus,
  onDryRun,
  onApplyMigration,
  onStartStaging,
  onApplyStaging,
  onDiscardStaging,
  onInspectFiles,
  onRequestRestoreCheckpoint,
  onRequestDeleteCheckpoint,
  onRevertToMatchedCode,
  onRedo,
  onAskAgent,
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
  linkPreview: AppLinkPreview | null;
  hasScreens: boolean;
  editing: boolean;
  viewing: boolean;
  activeViewport: PrototypeViewport;
  currentScreen: string | undefined;
  consoleOpen: boolean;
  requestedConsoleSection?: { readonly section: DebugConsoleSection; readonly nonce: number };
  migrationStatus: AppMigrationStatus | null;
  migrationCheckError: { readonly message: string; readonly retryable: boolean } | null;
  apiUnsupported: boolean;
  codeApi: number;
  dryRunResult: Extract<MigrationDryRunResult, { ok: true }> | null;
  migrationFailure: Extract<MigrationDryRunResult | MigrationApplyResult, { ok: false }> | null;
  migrationBusy: boolean;
  safeReadOnly: boolean;
  canRedo: boolean;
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
  onRetryMigrationStatus: () => void;
  onDryRun: () => void;
  onApplyMigration: () => void;
  onStartStaging: () => void;
  onApplyStaging: () => void;
  onDiscardStaging: () => void;
  onInspectFiles: () => void;
  onRequestRestoreCheckpoint: (checkpoint: AppCheckpointSummary) => void;
  onRequestDeleteCheckpoint: (checkpoint: AppCheckpointSummary) => void;
  onRevertToMatchedCode: () => void;
  onRedo: () => void;
  onAskAgent: (prompt: string) => void;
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
            {migrationStatus &&
              (migrationStatus.state !== "ready" || migrationStatus.staging?.active) && (
                <AppMigrationBanners
                  status={migrationStatus}
                  busy={migrationBusy}
                  canRedo={canRedo}
                  dryRunResult={dryRunResult}
                  lastFailure={migrationFailure}
                  onDryRun={onDryRun}
                  onApplyMigration={onApplyMigration}
                  onStartStaging={onStartStaging}
                  onApplyStaging={onApplyStaging}
                  onDiscardStaging={onDiscardStaging}
                  onInspectFiles={onInspectFiles}
                  onRequestRestore={onRequestRestoreCheckpoint}
                  onRevertToMatchedCode={onRevertToMatchedCode}
                  onRedo={onRedo}
                  onAskAgent={onAskAgent}
                />
              )}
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
              className={`app-stage${size && !safeReadOnly ? " app-stage-framed" : ""}`}
              data-viewport={activeViewport}
            >
              {safeReadOnly ? (
                <div
                  className="app-safe-state"
                  role={migrationCheckError ? "alert" : "status"}
                  data-testid="app-safe-state"
                >
                  {migrationCheckError ? (
                    <>
                      <OctagonAlert
                        className="app-safe-state-icon app-safe-state-icon--failure"
                        aria-hidden="true"
                      />
                      <p className="app-safe-state-title">Could not check app compatibility</p>
                      <p className="app-safe-state-detail">{migrationCheckError.message}</p>
                      {migrationCheckError.retryable && (
                        <Button size="xs" variant="default" onClick={onRetryMigrationStatus}>
                          Retry check
                        </Button>
                      )}
                    </>
                  ) : migrationStatus === null && !apiUnsupported ? (
                    <>
                      <Working label="Checking app compatibility" />
                      <p className="app-safe-state-detail">Checking app compatibility…</p>
                    </>
                  ) : (
                    <>
                      <ShieldAlert className="app-safe-state-icon" aria-hidden="true" />
                      <p className="app-safe-state-title">App paused in read-only safe state</p>
                      <p className="app-safe-state-detail">
                        {migrationStatus?.state === "unsupported-api" || apiUnsupported
                          ? `This app targets unsupported Scope API v${migrationStatus?.codeApi ?? codeApi}. Use the banner above to upgrade it before running.`
                          : migrationStatus?.state === "migration-needed"
                            ? `Run the v${migrationStatus.hostDataVersion} → v${migrationStatus.codeDataVersion} migration (or inspect a dry run) above before booting the new app code.`
                            : `Live app data (v${migrationStatus?.hostDataVersion}) is newer than app code (v${migrationStatus?.codeDataVersion}). Restore a matching checkpoint or update the code above.`}
                      </p>
                    </>
                  )}
                </div>
              ) : (
                <>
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
                </>
              )}
            </div>
            {!safeReadOnly &&
              floatingWindows.map((win) => (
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
            {!safeReadOnly && linkPreview && <AppLinkPreviewPill preview={linkPreview} />}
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
                  requestedSection={requestedConsoleSection}
                  migrationStatus={migrationStatus}
                  dryRunResult={dryRunResult}
                  migrationBusy={migrationBusy}
                  onStartStaging={onStartStaging}
                  onApplyStaging={onApplyStaging}
                  onDiscardStaging={onDiscardStaging}
                  onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
                  onRequestDeleteCheckpoint={onRequestDeleteCheckpoint}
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
  const [requestedConsoleSection, setRequestedConsoleSection] = useState<
    { readonly section: DebugConsoleSection; readonly nonce: number } | undefined
  >();
  const [migrationEntry, setMigrationEntry] = useState<{
    readonly status: AppMigrationStatus;
    readonly signature: number;
  } | null>(null);
  const [migrationCheckError, setMigrationCheckError] = useState<{
    readonly message: string;
    readonly retryable: boolean;
  } | null>(null);
  const [dryRunResult, setDryRunResult] = useState<Extract<
    MigrationDryRunResult,
    { ok: true }
  > | null>(null);
  const [migrationFailure, setMigrationFailure] = useState<Extract<
    MigrationDryRunResult | MigrationApplyResult,
    { ok: false }
  > | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<AppCheckpointSummary | null>(null);
  const [pendingDeleteCheckpoint, setPendingDeleteCheckpoint] =
    useState<AppCheckpointSummary | null>(null);
  const openCapabilitiesFrameRef = useRef(0);
  const shownScreen = useRef<string>(undefined);
  const frame = useRef<HTMLIFrameElement>(null);

  const hasSnapshot = Boolean(records.snapshot);
  const contentSignature = useMemo(() => contentKey(content), [content]);
  const contentSignatureRef = useRef(contentSignature);
  contentSignatureRef.current = contentSignature;
  const migrationReqRef = useRef(0);
  const apiUnsupportedLocal = useMemo(
    () => checkAppApiCompatibility(parts.meta.api) !== "supported",
    [parts.meta.api],
  );

  const migrationStatus =
    hasSnapshot &&
    migrationEntry !== null &&
    migrationEntry.signature === contentSignature &&
    migrationEntry.status.codeDataVersion === parts.meta.dataVersion &&
    migrationEntry.status.codeApi === parts.meta.api
      ? migrationEntry.status
      : null;
  const safeReadOnly =
    apiUnsupportedLocal || migrationStatus === null || migrationStatus.state !== "ready";

  const refreshMigrationStatus = useCallback(async () => {
    const reqId = ++migrationReqRef.current;
    const reqSignature = contentSignatureRef.current;
    if (!hasAppBridge()) {
      setMigrationEntry(null);
      setMigrationCheckError({
        message:
          "Compatibility check is unavailable right now. Reload or restart Scope to try again.",
        retryable: false,
      });
      return;
    }
    setMigrationCheckError(null);
    try {
      const next = await appIpc.migrationStatus(context.tabId);
      if (reqId !== migrationReqRef.current || reqSignature !== contentSignatureRef.current) {
        return;
      }
      setMigrationEntry({ status: next, signature: reqSignature });
      setMigrationCheckError(null);
      if (next.state === "ready") {
        setDryRunResult(null);
        setMigrationFailure(null);
      }
    } catch {
      if (reqId !== migrationReqRef.current || reqSignature !== contentSignatureRef.current) {
        return;
      }
      setMigrationEntry(null);
      setMigrationCheckError({
        message:
          "Could not check this app's compatibility right now. Try checking again or reload the tab.",
        retryable: true,
      });
    }
  }, [context.tabId]);

  useEffect(() => {
    if (!hasSnapshot) return;
    setDryRunResult(null);
    setMigrationFailure(null);
    void refreshMigrationStatus();
  }, [hasSnapshot, refreshMigrationStatus, contentSignature]);

  useEffect(() => {
    if (!hasSnapshot) return;
    return appIpc.onEvent("migration-changed", (event) => {
      if (event.tabId === context.tabId) void refreshMigrationStatus();
    });
  }, [hasSnapshot, context.tabId, refreshMigrationStatus]);

  useEffect(() => {
    if (viewing) {
      cancelAnimationFrame(openCapabilitiesFrameRef.current);
      setConsoleOpen(false);
    }
  }, [viewing]);

  useEffect(() => {
    if (!editing) {
      setCapabilitiesOpen(false);
    }
  }, [editing]);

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
    mainFrameMounted: !safeReadOnly,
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
    if (!hasAppBridge()) return;
    const isActive = active && !tab.hidden;
    void appIpc.setTabActive({ tabId: context.tabId, active: isActive }).catch(() => {});
    return () => {
      if (isActive) {
        void appIpc.setTabActive({ tabId: context.tabId, active: false }).catch(() => {});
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
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const viewingRef = useRef(viewing);
  viewingRef.current = viewing;
  const setModeRef = useRef(setMode);
  setModeRef.current = setMode;
  const setTabCommandsRef = useRef(context.setTabCommands);
  setTabCommandsRef.current = context.setTabCommands;
  useEffect(() => {
    const commands: TabCommand[] = [
      {
        id: "app-mode",
        title: mode === "edit" ? "Use app" : "Edit app",
        keywords: "app mode edit use build preview chat",
        icon: mode === "edit" ? Play : Pencil,
        onSelect: () => {
          setModeRef.current(modeRef.current === "edit" ? "use" : "edit");
        },
      },
      ...(!viewing
        ? [
            {
              id: "app-capabilities",
              title: "App capabilities",
              keywords: "app capabilities permissions external links windows grants",
              icon: Shield,
              onSelect: () => {
                if (viewingRef.current) return;
                if (modeRef.current !== "edit") {
                  setModeRef.current("edit");
                }
                cancelAnimationFrame(openCapabilitiesFrameRef.current);
                openCapabilitiesFrameRef.current = requestAnimationFrame(() => {
                  if (!viewingRef.current) setCapabilitiesOpen(true);
                });
              },
            },
            {
              id: "app-console",
              title: consoleOpen ? "Close Console" : "Open Console",
              keywords: "app debug console activity ledger logs vfs files errors inspector ui",
              icon: Terminal,
              pressed: consoleOpen,
              onSelect: () => {
                setConsoleOpen((prev) => !prev);
              },
            },
          ]
        : []),
    ];
    setTabCommandsRef.current(commands);
  }, [mode, viewing, consoleOpen]);
  useEffect(
    () => () => {
      cancelAnimationFrame(openCapabilitiesFrameRef.current);
      setTabCommandsRef.current([]);
    },
    [],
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

  const settingsContext = useContext(SettingsContext);
  const cardChatAllowed = Boolean(settingsContext?.settings?.cardChatEnabled);
  const chatEnabled = Boolean(cardChatAllowed && editing && active && !tab.hidden);
  const { panel: chatPanel, save: saveChatPanel } = useChatPanel();
  const chatOpen = chatEnabled && !chatPanel.hidden;

  const openConsoleSection = useCallback(
    (section: DebugConsoleSection) => {
      if (viewing) return;
      setConsoleOpen(true);
      setRequestedConsoleSection({ section, nonce: Date.now() });
    },
    [viewing],
  );

  const askAgent = useCallback(
    (prompt: string) => {
      const clampedPrompt =
        prompt.length > MAX_MESSAGE - 200
          ? `${prompt.slice(0, MAX_MESSAGE - 220)}… [truncated]`
          : prompt;
      setMode("edit");
      if (cardChatAllowed) {
        if (chatPanel.hidden) saveChatPanel({ ...chatPanel, hidden: false });
        void window.scope
          .chatPrefill({ target: { tabId: context.tabId, cardId }, text: clampedPrompt })
          .catch(() => {});
      } else {
        setNotice(
          `Card chat is off in Settings. Turn on Card chat in Settings or ask your agent: "${clampedPrompt}"`,
        );
      }
    },
    [setMode, cardChatAllowed, chatPanel, saveChatPanel, context.tabId, cardId],
  );

  const handleDryRun = useCallback(async () => {
    setMigrationBusy(true);
    setMigrationFailure(null);
    try {
      const result = await appIpc.migrationRun({ tabId: context.tabId, dryRun: true });
      if (result.ok) {
        setDryRunResult(result as Extract<MigrationDryRunResult, { ok: true }>);
      } else {
        setDryRunResult(null);
        setMigrationFailure(result);
      }
    } catch (failure) {
      setMigrationFailure({
        ok: false,
        fromVersion: migrationStatus?.hostDataVersion ?? 1,
        toVersion: migrationStatus?.codeDataVersion ?? 1,
        phase: "migrate",
        failedStep: null,
        error: failure instanceof Error ? failure.message : "Dry run failed.",
        durationMs: 0,
      });
    } finally {
      setMigrationBusy(false);
    }
  }, [context.tabId, migrationStatus?.hostDataVersion, migrationStatus?.codeDataVersion]);

  const handleApplyMigration = useCallback(async () => {
    setMigrationBusy(true);
    setMigrationFailure(null);
    try {
      const result = await appIpc.migrationRun({ tabId: context.tabId, dryRun: false });
      if (result.ok) {
        setDryRunResult(null);
        setMigrationFailure(null);
        setNotice(
          `Migrated data from v${result.fromVersion} to v${result.toVersion} and saved a rollback checkpoint.`,
        );
        await refreshMigrationStatus();
        setReloads((count) => count + 1);
      } else {
        setMigrationFailure(result);
      }
    } catch (failure) {
      setMigrationFailure({
        ok: false,
        fromVersion: migrationStatus?.hostDataVersion ?? 1,
        toVersion: migrationStatus?.codeDataVersion ?? 1,
        phase: "migrate",
        failedStep: null,
        error: failure instanceof Error ? failure.message : "Migration failed.",
        durationMs: 0,
      });
    } finally {
      setMigrationBusy(false);
    }
  }, [
    context.tabId,
    migrationStatus?.hostDataVersion,
    migrationStatus?.codeDataVersion,
    refreshMigrationStatus,
  ]);

  const handleStartStaging = useCallback(async () => {
    setMigrationBusy(true);
    try {
      const res = await appIpc.migrationStagingStart(context.tabId);
      if (!res.ok) {
        setNotice(res.error);
        return;
      }
      setMigrationEntry({ status: res.status, signature: contentSignatureRef.current });
      openConsoleSection("files");
      askAgent(
        `A staging copy of this app's VFS is active (live data is untouched). Use the vfs_* tools to migrate the staged files to match data v${res.status.codeDataVersion}, then summarize the changes so I can review and apply the copy.`,
      );
    } finally {
      setMigrationBusy(false);
    }
  }, [context.tabId, openConsoleSection, askAgent]);

  const handleApplyStaging = useCallback(async () => {
    setMigrationBusy(true);
    try {
      const res = await appIpc.migrationStagingApply(context.tabId);
      if (!res.ok) {
        setNotice(res.error);
        return;
      }
      setMigrationEntry({ status: res.status, signature: contentSignatureRef.current });
      setDryRunResult(null);
      setMigrationFailure(null);
      setNotice("Applied staging migration copy and saved a rollback checkpoint.");
      setReloads((count) => count + 1);
    } finally {
      setMigrationBusy(false);
    }
  }, [context.tabId]);

  const handleDiscardStaging = useCallback(async () => {
    setMigrationBusy(true);
    try {
      const res = await appIpc.migrationStagingDiscard(context.tabId);
      if (!res.ok) {
        setNotice(res.error);
        return;
      }
      setMigrationEntry({ status: res.status, signature: contentSignatureRef.current });
      setNotice("Discarded staging migration copy. Live VFS files were left untouched.");
    } finally {
      setMigrationBusy(false);
    }
  }, [context.tabId]);

  const handleRevertToMatchedCode = useCallback(async () => {
    setMigrationBusy(true);
    try {
      const res = await appIpc.migrationRevertCode(context.tabId);
      if (!res.ok) {
        setNotice(res.error);
        return;
      }
      setDryRunResult(null);
      setMigrationFailure(null);
      setNotice(
        `Reverted app code to the previous version matching live data v${res.dataVersion}. Live app files were left untouched.`,
      );
      await records.reload();
      await refreshMigrationStatus();
      setReloads((count) => count + 1);
    } finally {
      setMigrationBusy(false);
    }
  }, [context.tabId, records, refreshMigrationStatus]);

  const handleConfirmDeleteCheckpoint = useCallback(async () => {
    if (!pendingDeleteCheckpoint) return;
    const target = pendingDeleteCheckpoint;
    setPendingDeleteCheckpoint(null);
    setMigrationBusy(true);
    try {
      const res = await appIpc.migrationDeleteCheckpoint({
        tabId: context.tabId,
        checkpointId: target.id,
      });
      if (!res.ok) {
        setNotice(res.error);
        return;
      }
      setMigrationEntry({ status: res.status, signature: contentSignatureRef.current });
      setNotice(`Deleted checkpoint "${target.label}".`);
    } finally {
      setMigrationBusy(false);
    }
  }, [pendingDeleteCheckpoint, context.tabId]);

  const handleConfirmRestore = useCallback(async () => {
    if (!pendingRestore) return;
    const target = pendingRestore;
    setPendingRestore(null);
    setMigrationBusy(true);
    try {
      const res = await appIpc.migrationRestoreCheckpoint({
        tabId: context.tabId,
        checkpointId: target.id,
      });
      if (!res.ok) {
        setNotice(res.error);
        return;
      }
      setDryRunResult(null);
      setMigrationFailure(null);
      setNotice(`Restored checkpoint "${res.checkpoint.label}" (data v${res.dataVersion}).`);
      await Promise.all([refreshMigrationStatus(), records.reload()]);
      setReloads((count) => count + 1);
    } finally {
      setMigrationBusy(false);
    }
  }, [pendingRestore, context.tabId, refreshMigrationStatus, records]);

  const cardHistory = records.snapshot?.history[cardId];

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
        linkPreview={capabilitiesHost.linkPreview}
        hasScreens={parts.screens.length > 0}
        editing={editing}
        viewing={viewing}
        activeViewport={editing ? viewport : "fit"}
        currentScreen={currentScreenName}
        consoleOpen={consoleOpen}
        requestedConsoleSection={requestedConsoleSection}
        migrationStatus={migrationStatus}
        migrationCheckError={migrationCheckError}
        apiUnsupported={apiUnsupportedLocal}
        codeApi={parts.meta.api}
        dryRunResult={dryRunResult}
        migrationFailure={migrationFailure}
        migrationBusy={migrationBusy}
        safeReadOnly={safeReadOnly}
        canRedo={Boolean(cardHistory?.canRedo)}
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
        onRetryMigrationStatus={() => void refreshMigrationStatus()}
        onDryRun={() => void handleDryRun()}
        onApplyMigration={() => void handleApplyMigration()}
        onStartStaging={() => void handleStartStaging()}
        onApplyStaging={() => void handleApplyStaging()}
        onDiscardStaging={() => void handleDiscardStaging()}
        onInspectFiles={() => openConsoleSection("files")}
        onRequestRestoreCheckpoint={(cp) => setPendingRestore(cp)}
        onRequestDeleteCheckpoint={(cp) => setPendingDeleteCheckpoint(cp)}
        onRevertToMatchedCode={() => void handleRevertToMatchedCode()}
        onRedo={() => step("redo")}
        onAskAgent={askAgent}
        onSaveChatPanel={saveChatPanel}
        onEnterEdit={() => setMode("edit")}
      />
      <AlertDialog
        open={pendingDeleteCheckpoint !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPendingDeleteCheckpoint(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete checkpoint?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDeleteCheckpoint
                ? `Deleting "${pendingDeleteCheckpoint.label}" (data v${pendingDeleteCheckpoint.dataVersion}, ${pendingDeleteCheckpoint.fileCount} ${pendingDeleteCheckpoint.fileCount === 1 ? "file" : "files"}) permanently removes this rollback snapshot and frees unused space. Live app files are not affected.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setPendingDeleteCheckpoint(null)}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction variant="stop" onClick={() => void handleConfirmDeleteCheckpoint()}>
              Delete checkpoint
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={pendingRestore !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPendingRestore(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore paired checkpoint?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingRestore
                ? `Restoring "${pendingRestore.label}" (data v${pendingRestore.dataVersion}, ${pendingRestore.fileCount} ${pendingRestore.fileCount === 1 ? "file" : "files"}, saved ${new Date(pendingRestore.createdAt).toLocaleString()}) replaces both live VFS files and app code. Any file writes or code edits made since this checkpoint will be lost.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setPendingRestore(null)}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleConfirmRestore()}>
              Restore checkpoint
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
              {capabilitiesHost.confirmation?.reason === "outside-allowlist"
                ? "This link points to a domain outside this app's allowed domains list."
                : capabilitiesHost.confirmation?.reason === "always-confirm"
                  ? "This app is configured to always prompt before opening external links."
                  : "An active agent turn or AI run in this app requested to open an external URL in your browser."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {capabilitiesHost.confirmation &&
            (() => {
              const confirmation = capabilitiesHost.confirmation;
              const inspected = inspectExternalLinkUrl(confirmation.url);
              if (!inspected) {
                return <p className="app-confirm-url">{stripBidiControlChars(confirmation.url)}</p>;
              }
              return (
                <div className="app-confirm-url-card" data-testid="app-confirm-url-card">
                  <div className="app-confirm-origin-row">
                    <span className="app-confirm-origin fm-mono" data-testid="app-confirm-origin">
                      {inspected.origin}
                    </span>
                    {confirmation.outsideAllowlist && (
                      <span
                        className="app-confirm-badge"
                        data-testid="app-confirm-outside-allowlist"
                      >
                        Outside allowlist
                      </span>
                    )}
                  </div>
                  <p className="app-confirm-url" data-testid="app-confirm-path">
                    {inspected.pathAndQuery}
                  </p>
                  {(inspected.hasQuery || inspected.isLongUrl) && (
                    <p className="app-confirm-warning" data-testid="app-confirm-url-warning">
                      {inspected.hasQuery && inspected.isLongUrl
                        ? "Long URL with query parameters. Check the full destination before opening."
                        : inspected.hasQuery
                          ? "This URL includes query parameters. Check the full destination before opening."
                          : "This is a long URL. Check the full destination before opening."}
                    </p>
                  )}
                </div>
              );
            })()}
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
