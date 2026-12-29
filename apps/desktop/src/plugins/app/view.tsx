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
  PendingLinkConfirmation,
} from "../../capabilities/contract.ts";
import {
  formatLinkPreviewHost,
  inspectExternalLinkUrl,
  stripBidiControlChars,
} from "../../capabilities/external-links-config.ts";
import type {
  AppCheckpointSummary,
  AppMigrationStatus,
} from "../../capabilities/migrations/contract.ts";
import {
  APP_CARD_ID,
  type CardContent,
  type CanvasWriteResult,
} from "../../canvas-records/contract.ts";
import { useCanvas } from "../../canvas-records/use-records.ts";
import {
  CHAT_PANEL_DEFAULT_WIDTH,
  CHAT_PANEL_MAX_WIDTH,
  CHAT_PANEL_MIN_WIDTH,
  MAX_MESSAGE,
  type ChatPanelState,
} from "../../card-chat/contract.ts";
import { useChatPaired, useChatPanel } from "../../card-chat/panel-state.ts";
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
import { contentKey, VIEWPORTS } from "../../prototype/frame-controls.tsx";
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
import { AppMigrationBanners } from "./migration-banner.tsx";
import { AppToolbar } from "./toolbar.tsx";
import {
  useAppMigration,
  type AppMigrationCheckError,
  type AppMigrationDryRunSuccess,
  type AppMigrationFailure,
} from "./use-app-migration.ts";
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

function AppConfirmationDialogs({
  pendingDeleteCheckpoint,
  pendingRestore,
  linkConfirmation,
  onCancelDeleteCheckpoint,
  onConfirmDeleteCheckpoint,
  onCancelRestoreCheckpoint,
  onConfirmRestoreCheckpoint,
  onResolveLinkConfirmation,
}: {
  pendingDeleteCheckpoint: AppCheckpointSummary | null;
  pendingRestore: AppCheckpointSummary | null;
  linkConfirmation: PendingLinkConfirmation | null;
  onCancelDeleteCheckpoint: () => void;
  onConfirmDeleteCheckpoint: () => void;
  onCancelRestoreCheckpoint: () => void;
  onConfirmRestoreCheckpoint: () => void;
  onResolveLinkConfirmation: (token: string, allow: boolean) => void;
}) {
  return (
    <>
      <AlertDialog
        open={pendingDeleteCheckpoint !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onCancelDeleteCheckpoint();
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
            <AlertDialogCancel onClick={onCancelDeleteCheckpoint}>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="stop" onClick={onConfirmDeleteCheckpoint}>
              Delete checkpoint
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={pendingRestore !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onCancelRestoreCheckpoint();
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
            <AlertDialogCancel onClick={onCancelRestoreCheckpoint}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={onConfirmRestoreCheckpoint}>
              Restore checkpoint
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={linkConfirmation !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && linkConfirmation) {
            onResolveLinkConfirmation(linkConfirmation.token, false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Open external link?</AlertDialogTitle>
            <AlertDialogDescription>
              {linkConfirmation?.reason === "outside-allowlist"
                ? "This link points to a domain outside this app's allowed domains list."
                : linkConfirmation?.reason === "always-confirm"
                  ? "This app is configured to always prompt before opening external links."
                  : "An active agent turn or AI run in this app requested to open an external URL in your browser."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {linkConfirmation &&
            (() => {
              const inspected = inspectExternalLinkUrl(linkConfirmation.url);
              if (!inspected) {
                return (
                  <p className="app-confirm-url">{stripBidiControlChars(linkConfirmation.url)}</p>
                );
              }
              return (
                <div className="app-confirm-url-card" data-testid="app-confirm-url-card">
                  <div className="app-confirm-origin-row">
                    <span className="app-confirm-origin fm-mono" data-testid="app-confirm-origin">
                      {inspected.origin}
                    </span>
                    {linkConfirmation.outsideAllowlist && (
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
                if (linkConfirmation) onResolveLinkConfirmation(linkConfirmation.token, false);
              }}
            >
              Deny
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (linkConfirmation) onResolveLinkConfirmation(linkConfirmation.token, true);
              }}
            >
              Allow
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

type AppStageIdentity = {
  readonly tabId: string;
  readonly title: string;
};

type AppStageFrameProps = {
  readonly frameKey: string;
  readonly frameName: string;
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
  readonly srcDoc: string;
  readonly content: CardContent;
  readonly hasScreens: boolean;
  readonly activeViewport: PrototypeViewport;
  readonly currentScreen: string | undefined;
  readonly onMainFrameLoad: () => void;
};

type AppStageHostProps = {
  readonly capabilityFlags: Record<string, boolean>;
  readonly floatingWindows: readonly AppFloatingWindow[];
  readonly linkToast: string;
  readonly linkPreview: AppLinkPreview | null;
  readonly runtimeErrors: readonly AppRuntimeError[];
  readonly activeDrive: AppDriveActiveState | null;
  readonly driveConfirmation: PendingDriveConfirmation | null;
  readonly driveTrace: readonly AppLiveDriveTraceEntry[];
  readonly driveCompleteVersion: number;
  readonly mainFrameReadyVersion: number;
  readonly onAttachWindow: (id: string, element: HTMLIFrameElement | null) => void;
  readonly onFocusWindow: (id: string) => void;
  readonly onCloseWindow: (id: string) => void;
  readonly onDismissLinkToast: () => void;
  readonly onClearErrors: () => void;
  readonly onStopDrive: () => void;
  readonly onResolveDriveConfirmation: (id: string, allow: boolean) => void;
  readonly onClearDriveTrace: () => void;
  readonly onRequestSnapshot: () => Promise<AppUiSnapshotItem[]>;
};

type AppStageMigrationProps = {
  readonly status: AppMigrationStatus | null;
  readonly checkError: AppMigrationCheckError | null;
  readonly apiUnsupported: boolean;
  readonly codeApi: number;
  readonly dryRunResult: AppMigrationDryRunSuccess | null;
  readonly failure: AppMigrationFailure | null;
  readonly busy: boolean;
  readonly safeReadOnly: boolean;
  readonly canRedo: boolean;
  readonly onRetryStatus: () => void;
  readonly onDryRun: () => void;
  readonly onApplyMigration: () => void;
  readonly onStartStaging: () => void;
  readonly onApplyStaging: () => void;
  readonly onDiscardStaging: () => void;
  readonly onInspectFiles: () => void;
  readonly onRequestRestoreCheckpoint: (checkpoint: AppCheckpointSummary) => void;
  readonly onRequestDeleteCheckpoint: (checkpoint: AppCheckpointSummary) => void;
  readonly onRevertToMatchedCode: () => void;
  readonly onRedo: () => void;
  readonly onAskAgent: (prompt: string) => void;
};

type AppStageConsoleProps = {
  readonly open: boolean;
  readonly section: DebugConsoleSection;
  readonly onSectionChange: (section: DebugConsoleSection) => void;
  readonly onClose: () => void;
};

type AppStageWorkspaceProps = {
  readonly editing: boolean;
  readonly viewing: boolean;
  readonly chatOpen: boolean;
  readonly chatPanel: ChatPanelState;
  readonly onSaveChatPanel: (panel: ChatPanelState) => void;
  readonly onEnterEdit: () => void;
};

function AppStage({
  identity,
  frame,
  host,
  migration,
  consolePanel,
  workspace,
}: {
  identity: AppStageIdentity;
  frame: AppStageFrameProps;
  host: AppStageHostProps;
  migration: AppStageMigrationProps;
  consolePanel: AppStageConsoleProps;
  workspace: AppStageWorkspaceProps;
}) {
  const [resizable] = useState(createResizableController);
  const [consoleResizable] = useState(createResizableController);
  const bodyRef = useRef<HTMLDivElement>(null);
  const chatStateRef = useRef({ open: workspace.chatOpen, panel: workspace.chatPanel });
  chatStateRef.current = { open: workspace.chatOpen, panel: workspace.chatPanel };
  const { size } = VIEWPORTS[frame.activeViewport];
  const showConsole = consolePanel.open && !workspace.viewing;

  useEffect(() => {
    if (!workspace.chatOpen) return;
    resizable.resize("chat", `${workspace.chatPanel.width}px`);
  }, [workspace.chatOpen, workspace.chatPanel.width, resizable]);

  return (
    <Resizable
      ref={bodyRef}
      controller={resizable}
      orientation="horizontal"
      step={2}
      largeStep={6}
      className="app-workspace"
      render={(props, state) => (
        <div {...props} data-resizing={workspace.chatOpen && state.dragging ? "true" : undefined} />
      )}
      onLayoutCommit={(layout, details) => {
        const latest = chatStateRef.current;
        if (!latest.open || details.reason === "resize" || details.reason === "imperative") return;
        const width = measureChatWidth(bodyRef.current, layout, latest.panel.width);
        if (width !== null && width !== latest.panel.width) {
          workspace.onSaveChatPanel({ ...latest.panel, width });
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
            {migration.status &&
              (migration.status.state !== "ready" || migration.status.staging?.active) && (
                <AppMigrationBanners
                  status={migration.status}
                  busy={migration.busy}
                  canRedo={migration.canRedo}
                  dryRunResult={migration.dryRunResult}
                  lastFailure={migration.failure}
                  onDryRun={migration.onDryRun}
                  onApplyMigration={migration.onApplyMigration}
                  onStartStaging={migration.onStartStaging}
                  onApplyStaging={migration.onApplyStaging}
                  onDiscardStaging={migration.onDiscardStaging}
                  onInspectFiles={migration.onInspectFiles}
                  onRequestRestore={migration.onRequestRestoreCheckpoint}
                  onRevertToMatchedCode={migration.onRevertToMatchedCode}
                  onRedo={migration.onRedo}
                  onAskAgent={migration.onAskAgent}
                />
              )}
            {host.activeDrive && (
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
                    {formatActorLabel(host.activeDrive.actor)} · {host.activeDrive.tool}
                    {host.activeDrive.windowId !== "main" ? ` (${host.activeDrive.windowId})` : ""}
                  </span>
                  <Button
                    size="xs"
                    variant="destructive"
                    className="app-drive-stop-btn"
                    aria-label="Stop agent drive"
                    data-testid="app-live-drive-stop"
                    onClick={host.onStopDrive}
                  >
                    <Square aria-hidden="true" /> Stop
                  </Button>
                </div>
                {host.driveConfirmation && (
                  <div
                    className="app-drive-confirm"
                    role="region"
                    aria-label="Confirm agent action"
                    data-testid="app-drive-confirm-prompt"
                  >
                    <div className="app-drive-confirm-copy">
                      <ShieldAlert size={14} aria-hidden="true" />
                      <span>
                        <strong>Confirmation required:</strong> {host.driveConfirmation.confirm}
                      </span>
                      {(host.driveConfirmation.label || host.driveConfirmation.ref) && (
                        <span className="app-drive-confirm-target fm-mono">
                          {host.driveConfirmation.action} →{" "}
                          {host.driveConfirmation.label ?? host.driveConfirmation.ref}
                        </span>
                      )}
                    </div>
                    <div className="app-drive-confirm-actions">
                      <Button
                        size="xs"
                        variant="outline"
                        data-testid="app-drive-confirm-deny"
                        onClick={() =>
                          host.onResolveDriveConfirmation(host.driveConfirmation!.id, false)
                        }
                      >
                        Deny
                      </Button>
                      <Button
                        size="xs"
                        variant="default"
                        data-testid="app-drive-confirm-allow"
                        onClick={() =>
                          host.onResolveDriveConfirmation(host.driveConfirmation!.id, true)
                        }
                      >
                        Allow
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
            <div
              className={`app-stage${size && !migration.safeReadOnly ? " app-stage-framed" : ""}`}
              data-viewport={frame.activeViewport}
            >
              {migration.safeReadOnly ? (
                <div
                  className="app-safe-state"
                  role={migration.checkError ? "alert" : "status"}
                  data-testid="app-safe-state"
                >
                  {migration.checkError ? (
                    <>
                      <OctagonAlert
                        className="app-safe-state-icon app-safe-state-icon--failure"
                        aria-hidden="true"
                      />
                      <p className="app-safe-state-title">Could not check app compatibility</p>
                      <p className="app-safe-state-detail">{migration.checkError.message}</p>
                      {migration.checkError.retryable && (
                        <Button size="xs" variant="default" onClick={migration.onRetryStatus}>
                          Retry check
                        </Button>
                      )}
                    </>
                  ) : migration.status === null && !migration.apiUnsupported ? (
                    <>
                      <Working label="Checking app compatibility" />
                      <p className="app-safe-state-detail">Checking app compatibility…</p>
                    </>
                  ) : (
                    <>
                      <ShieldAlert className="app-safe-state-icon" aria-hidden="true" />
                      <p className="app-safe-state-title">App paused in read-only safe state</p>
                      <p className="app-safe-state-detail">
                        {migration.status?.state === "unsupported-api" || migration.apiUnsupported
                          ? `This app targets unsupported Scope API v${migration.status?.codeApi ?? migration.codeApi}. Use the banner above to upgrade it before running.`
                          : migration.status?.state === "migration-needed"
                            ? `Run the v${migration.status.hostDataVersion} → v${migration.status.codeDataVersion} migration (or inspect a dry run) above before booting the new app code.`
                            : `Live app data (v${migration.status?.hostDataVersion}) is newer than app code (v${migration.status?.codeDataVersion}). Restore a matching checkpoint or update the code above.`}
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
                      key={frame.frameKey}
                      ref={frame.frameRef}
                      name={frame.frameName}
                      className="prototype-frame"
                      title={identity.title}
                      sandbox={PROTOTYPE_SANDBOX}
                      {...{ csp: PROTOTYPE_FRAME_POLICY }}
                      srcDoc={frame.srcDoc}
                      onLoad={frame.onMainFrameLoad}
                      style={size ? { width: size[0], height: size[1] } : undefined}
                    />
                  </div>
                  {!frame.hasScreens && (
                    <p className="prototype-empty content-notice" role="status">
                      {workspace.editing
                        ? "This app has no screens yet."
                        : "This app has no screens yet. Switch to Edit to build it."}
                    </p>
                  )}
                </>
              )}
            </div>
            {!migration.safeReadOnly &&
              host.floatingWindows.map((win) => (
                <AppFloatingWindowView
                  key={win.id}
                  win={win}
                  content={frame.content}
                  capabilities={host.capabilityFlags}
                  onAttach={host.onAttachWindow}
                  onFocus={host.onFocusWindow}
                  onCloseWindow={host.onCloseWindow}
                />
              ))}
            {!migration.safeReadOnly && host.linkPreview && (
              <AppLinkPreviewPill preview={host.linkPreview} />
            )}
            {host.linkToast && (
              <div className="app-link-toast" role="status" aria-live="polite">
                <span className="app-link-toast-text">{host.linkToast}</span>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Dismiss link notice"
                  onClick={host.onDismissLinkToast}
                >
                  <X />
                </Button>
              </div>
            )}
            {!workspace.editing && !workspace.viewing && (
              <div className="app-use-controls">
                <Button
                  size="xs"
                  variant="secondary"
                  className="app-edit-trigger"
                  aria-label="Edit app"
                  title="Edit app"
                  onClick={workspace.onEnterEdit}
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
                  tabId={identity.tabId}
                  vfsGranted={Boolean(host.capabilityFlags.vfs)}
                  currentScreen={frame.currentScreen}
                  frameKey={frame.frameKey}
                  frameReadyVersion={host.mainFrameReadyVersion}
                  driveCompleteVersion={host.driveCompleteVersion}
                  errors={host.runtimeErrors}
                  driveTrace={host.driveTrace}
                  section={consolePanel.section}
                  onSectionChange={consolePanel.onSectionChange}
                  migrationStatus={migration.status}
                  dryRunResult={migration.dryRunResult}
                  migrationBusy={migration.busy}
                  onStartStaging={migration.onStartStaging}
                  onApplyStaging={migration.onApplyStaging}
                  onDiscardStaging={migration.onDiscardStaging}
                  onRequestRestoreCheckpoint={migration.onRequestRestoreCheckpoint}
                  onRequestDeleteCheckpoint={migration.onRequestDeleteCheckpoint}
                  onClearErrors={host.onClearErrors}
                  onClearDriveTrace={host.onClearDriveTrace}
                  onRequestSnapshot={host.onRequestSnapshot}
                  onClose={consolePanel.onClose}
                />
              </ResizablePanel>
            </>
          )}
        </Resizable>
      </ResizablePanel>
      {workspace.chatOpen && (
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
              workspace.onSaveChatPanel({ ...workspace.chatPanel, width });
            }}
          />
          <ResizablePanel
            id="chat"
            className="app-chat-panel"
            defaultSize={`${workspace.chatPanel.width}px`}
            minSize={`${CHAT_PANEL_MIN_WIDTH}px`}
            maxSize={`${CHAT_PANEL_MAX_WIDTH}px`}
          >
            <ChatSlot
              tabId={identity.tabId}
              cardId={APP_CARD_ID}
              width={workspace.chatPanel.width}
            />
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
  const { mode } = appState.data;
  const editing = mode === "edit" && !viewing;
  const [notice, setNotice] = useState("");
  const records = useCanvas(context.tabId, setNotice);
  const content = records.snapshot?.cards[APP_CARD_ID]?.content ?? EMPTY_CONTENT;
  const parts = useMemo(() => prototypeParts(content), [content]);

  const [viewport, setViewport] = useState<PrototypeViewport>(
    appState.data.viewport ?? parts.meta.viewport,
  );
  const [reloads, setReloads] = useState(0);
  const [screen, setScreen] = useState<string>();
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [consoleSection, setConsoleSection] = useState<DebugConsoleSection>("activity");
  const openCapabilitiesFrameRef = useRef(0);
  const shownScreen = useRef<string>(undefined);
  const frame = useRef<HTMLIFrameElement>(null);

  const hasSnapshot = Boolean(records.snapshot);
  const contentSignature = useMemo(() => contentKey(content), [content]);

  const reloadFrame = useCallback(() => setReloads((count) => count + 1), []);

  const show = useCallback((name: string) => {
    shownScreen.current = name;
    setScreen(name);
  }, []);

  const setMode = useCallback(
    (next: AppMode) => {
      if (next !== mode)
        context.updateState({ version: 1, data: { ...appState.data, mode: next } });
    },
    [mode, context, appState.data],
  );

  const settingsContext = useContext(SettingsContext);
  const paired = useChatPaired(context.tabId, APP_CARD_ID);
  const cardChatAllowed = Boolean(settingsContext?.settings?.cardChatEnabled || paired);
  const chatEnabled = Boolean(cardChatAllowed && editing && active && !tab.hidden);
  const { panel: chatPanel, save: saveChatPanel } = useChatPanel();
  const chatOpen = chatEnabled && !chatPanel.hidden;

  const openConsoleSection = useCallback(
    (section: DebugConsoleSection) => {
      if (viewing) return;
      setConsoleOpen(true);
      setConsoleSection(section);
    },
    [viewing],
  );

  const openFilesConsole = useCallback(() => openConsoleSection("files"), [openConsoleSection]);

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
          .chatPrefill({
            target: { tabId: context.tabId, cardId: APP_CARD_ID },
            text: clampedPrompt,
          })
          .catch(() => {});
      } else {
        setNotice(
          `Card chat is off in Settings. Turn on Card chat in Settings or ask your agent: "${clampedPrompt}"`,
        );
      }
    },
    [setMode, cardChatAllowed, chatPanel, saveChatPanel, context.tabId],
  );

  const migration = useAppMigration({
    tabId: context.tabId,
    hasSnapshot,
    contentSignature,
    codeApi: parts.meta.api,
    codeDataVersion: parts.meta.dataVersion,
    onNotice: setNotice,
    onReloadRecords: records.reload,
    onReloadFrame: reloadFrame,
    onOpenFilesConsole: openFilesConsole,
    onAskAgent: askAgent,
  });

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

  useEffect(() => {
    if (!appState.data.viewport) setViewport(parts.meta.viewport);
  }, [parts.meta.viewport, appState.data.viewport]);

  // Remount the sandboxed frame whenever the saved records change or the person reloads;
  // updating srcDoc in place on a sandboxed iframe leaves Chromium's layout uninitialized.
  const frameKey = `${reloads}:${contentSignature}`;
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
    mainFrameMounted: !migration.safeReadOnly,
    active: active && !tab.hidden,
    onScreenChange: show,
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

  const currentScreenName = startScreen(parts, screen);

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
      if (capabilitiesHost.navigateScreen(name)) return;
      show(name);
      reloadFrame();
    },
    [capabilitiesHost.navigateScreen, show, reloadFrame],
  );

  const step = useCallback(
    (direction: "undo" | "redo") => {
      void records.step({ card: APP_CARD_ID }, direction).then((result: CanvasWriteResult) => {
        if (result.ok && result.kept.length) setNotice("Kept newer changes as they are now.");
      });
    },
    [records.step],
  );

  useEffect(() => context.onBeforeClose(() => records.flush()), [context, records.flush]);

  // Leaving Edit mode or hiding the app tab stops its chat program; switching to another tab
  // or previewing fullscreen View/Present hides the panel without stopping a running turn.
  const chatOpenTarget = mode === "edit" && !tab.hidden;
  const shownChat = useRef(chatOpenTarget);
  useEffect(() => {
    const before = shownChat.current;
    shownChat.current = chatOpenTarget;
    if (before && !chatOpenTarget) {
      void window.scope
        .chatLayout({
          target: { tabId: context.tabId, cardId: APP_CARD_ID },
          bounds: null,
          closed: true,
        })
        .catch(() => {});
    }
  }, [chatOpenTarget, context.tabId]);

  const cardHistory = records.snapshot?.history[APP_CARD_ID];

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
          history={records.snapshot.history[APP_CARD_ID]}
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
          onReload={reloadFrame}
          onClearErrors={capabilitiesHost.clearRuntimeErrors}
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
        identity={{ tabId: context.tabId, title: tab.title }}
        frame={{
          frameKey,
          frameName: mainFrameName,
          frameRef: frame,
          srcDoc,
          content,
          hasScreens: parts.screens.length > 0,
          activeViewport: editing ? viewport : "fit",
          currentScreen: currentScreenName,
          onMainFrameLoad: capabilitiesHost.onMainFrameLoad,
        }}
        host={{
          capabilityFlags,
          floatingWindows: capabilitiesHost.windows,
          linkToast: capabilitiesHost.linkToast,
          linkPreview: capabilitiesHost.linkPreview,
          runtimeErrors: capabilitiesHost.runtimeErrors,
          activeDrive: capabilitiesHost.activeDrive,
          driveConfirmation: capabilitiesHost.driveConfirmation,
          driveTrace: capabilitiesHost.driveTrace,
          driveCompleteVersion: capabilitiesHost.driveCompleteVersion,
          mainFrameReadyVersion: capabilitiesHost.mainFrameReadyVersion,
          onAttachWindow: capabilitiesHost.attachWindowFrame,
          onFocusWindow: capabilitiesHost.focusWindow,
          onCloseWindow: capabilitiesHost.closeWindow,
          onDismissLinkToast: capabilitiesHost.dismissLinkToast,
          onClearErrors: capabilitiesHost.clearRuntimeErrors,
          onStopDrive: capabilitiesHost.stopDrive,
          onResolveDriveConfirmation: capabilitiesHost.resolveDriveConfirmation,
          onClearDriveTrace: capabilitiesHost.clearDriveTrace,
          onRequestSnapshot: capabilitiesHost.requestSnapshot,
        }}
        migration={{
          status: migration.status,
          checkError: migration.checkError,
          apiUnsupported: migration.apiUnsupported,
          codeApi: parts.meta.api,
          dryRunResult: migration.dryRunResult,
          failure: migration.failure,
          busy: migration.busy,
          safeReadOnly: migration.safeReadOnly,
          canRedo: Boolean(cardHistory?.canRedo),
          onRetryStatus: () => void migration.refreshStatus(),
          onDryRun: () => void migration.dryRun(),
          onApplyMigration: () => void migration.applyMigration(),
          onStartStaging: () => void migration.startStaging(),
          onApplyStaging: () => void migration.applyStaging(),
          onDiscardStaging: () => void migration.discardStaging(),
          onInspectFiles: openFilesConsole,
          onRequestRestoreCheckpoint: migration.requestRestoreCheckpoint,
          onRequestDeleteCheckpoint: migration.requestDeleteCheckpoint,
          onRevertToMatchedCode: () => void migration.revertToMatchedCode(),
          onRedo: () => step("redo"),
          onAskAgent: askAgent,
        }}
        consolePanel={{
          open: consoleOpen,
          section: consoleSection,
          onSectionChange: setConsoleSection,
          onClose: () => setConsoleOpen(false),
        }}
        workspace={{
          editing,
          viewing,
          chatOpen,
          chatPanel,
          onSaveChatPanel: saveChatPanel,
          onEnterEdit: () => setMode("edit"),
        }}
      />
      <AppConfirmationDialogs
        pendingDeleteCheckpoint={migration.pendingDeleteCheckpoint}
        pendingRestore={migration.pendingRestore}
        linkConfirmation={capabilitiesHost.confirmation}
        onCancelDeleteCheckpoint={migration.cancelDeleteCheckpoint}
        onConfirmDeleteCheckpoint={() => void migration.confirmDeleteCheckpoint()}
        onCancelRestoreCheckpoint={migration.cancelRestoreCheckpoint}
        onConfirmRestoreCheckpoint={() => void migration.confirmRestoreCheckpoint()}
        onResolveLinkConfirmation={(token, allow) =>
          void capabilitiesHost.resolveConfirmation(token, allow)
        }
      />
    </div>
  );
}
