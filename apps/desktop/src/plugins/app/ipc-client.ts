import type {
  AbortAppAiRunRequest,
  AppCommand,
  AppCommandResultMap,
  AppEvent,
  AppLiveDriveConfirmStateRequest,
  AppLiveDriveResultRequest,
  AppVfsApplyRequest,
  AppVfsExportRequest,
  AppVfsHistoryRequest,
  AppVfsReadRequest,
  ConfirmAppCapabilityRequest,
  InvokeAppCapabilityRequest,
  InvokeAppCapabilityResult,
  ReadAppCapabilityLogRequest,
  RegisterAppFrameRequest,
  ReportAppWebMcpToolsRequest,
  SetAppCapabilityRequest,
  SetAppTabActiveRequest,
  UnregisterAppFrameRequest,
} from "../../capabilities/contract.ts";
import type {
  AppDeleteCheckpointRequest,
  AppMigrationRunRequest,
  AppRestoreCheckpointRequest,
  AppStagingReadRequest,
} from "../../capabilities/migrations/contract.ts";

export function hasAppBridge(): boolean {
  return typeof window.scope?.app?.command === "function";
}

export function appCommand<C extends AppCommand>(
  input: C,
): Promise<AppCommandResultMap[C["action"]]> {
  return window.scope.app.command(input);
}

export function invokeAppCapability(
  input: InvokeAppCapabilityRequest,
): Promise<InvokeAppCapabilityResult> {
  return window.scope.app.invokeCapability(input);
}

type RawAppEventSubscribe = (listener: (event: AppEvent) => void) => () => void;

let activeEventSource: RawAppEventSubscribe | null = null;
let activeEventUnsubscribe: (() => void) | null = null;
const appEventListeners = new Set<(event: AppEvent) => void>();

function detachAppEventSource(): void {
  const unsubscribe = activeEventUnsubscribe;
  activeEventSource = null;
  activeEventUnsubscribe = null;
  if (unsubscribe) {
    try {
      unsubscribe();
    } catch {
      // Ignore cleanup errors if tests replaced window.scope before unmounting.
    }
  }
}

function dispatchAppEvent(event: AppEvent): void {
  for (const listener of [...appEventListeners]) {
    try {
      listener(event);
    } catch (error) {
      console.error(error);
    }
  }
}

export function subscribeAppEvents(listener: (event: AppEvent) => void): () => void {
  const subscribe = window.scope?.app?.onEvent;
  if (typeof subscribe !== "function") return () => {};
  appEventListeners.add(listener);
  if (activeEventSource !== subscribe) {
    detachAppEventSource();
    activeEventSource = subscribe;
    try {
      activeEventUnsubscribe = subscribe(dispatchAppEvent);
    } catch (error) {
      appEventListeners.delete(listener);
      activeEventSource = null;
      throw error;
    }
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    appEventListeners.delete(listener);
    if (appEventListeners.size === 0) {
      detachAppEventSource();
    }
  };
}

export function onAppEvent<T extends AppEvent["type"]>(
  type: T,
  listener: (event: Extract<AppEvent, { type: T }>) => void,
): () => void {
  return subscribeAppEvents((event) => {
    if (event.type === type) {
      listener(event as Extract<AppEvent, { type: T }>);
    }
  });
}

export const appIpc = {
  readCapabilities: (tabId: string) => appCommand({ action: "capabilities-read", tabId }),
  setCapability: (input: SetAppCapabilityRequest) =>
    appCommand({ action: "capabilities-set", ...input }),
  readCapabilityLog: (input: ReadAppCapabilityLogRequest) =>
    appCommand({ action: "capability-log", ...input }),
  confirmCapability: (input: ConfirmAppCapabilityRequest) =>
    appCommand({ action: "capability-confirm", ...input }),
  registerFrame: (input: RegisterAppFrameRequest) =>
    appCommand({ action: "register-frame", ...input }),
  unregisterFrame: (input: UnregisterAppFrameRequest) =>
    appCommand({ action: "unregister-frame", ...input }),
  setTabActive: (input: SetAppTabActiveRequest) =>
    appCommand({ action: "set-active-tab", ...input }),
  vfsSnapshot: (tabId: string) => appCommand({ action: "vfs-snapshot", tabId }),
  vfsRecentDeletes: (tabId: string) => appCommand({ action: "vfs-recent-deletes", tabId }),
  vfsRead: (input: AppVfsReadRequest) => appCommand({ action: "vfs-read", ...input }),
  vfsHistory: (input: AppVfsHistoryRequest) => appCommand({ action: "vfs-history", ...input }),
  vfsApply: (input: AppVfsApplyRequest) => appCommand({ action: "vfs-apply", ...input }),
  vfsExport: (input: AppVfsExportRequest) => appCommand({ action: "vfs-export", ...input }),
  migrationStatus: (tabId: string) => appCommand({ action: "migration-status", tabId }),
  migrationRun: (input: AppMigrationRunRequest) =>
    appCommand({ action: "migration-run", ...input }),
  migrationRestoreCheckpoint: (input: AppRestoreCheckpointRequest) =>
    appCommand({ action: "migration-restore-checkpoint", ...input }),
  migrationDeleteCheckpoint: (input: AppDeleteCheckpointRequest) =>
    appCommand({ action: "migration-delete-checkpoint", ...input }),
  migrationRevertCode: (tabId: string) => appCommand({ action: "migration-revert-code", tabId }),
  migrationStagingStart: (tabId: string) =>
    appCommand({ action: "migration-staging-start", tabId }),
  migrationStagingRead: (input: AppStagingReadRequest) =>
    appCommand({ action: "migration-staging-read", ...input }),
  migrationStagingApply: (tabId: string) =>
    appCommand({ action: "migration-staging-apply", tabId }),
  migrationStagingDiscard: (tabId: string) =>
    appCommand({ action: "migration-staging-discard", tabId }),
  reportWebMcpTools: (input: ReportAppWebMcpToolsRequest) =>
    appCommand({ action: "webmcp-tools", ...input }),
  sendDriveResult: (input: AppLiveDriveResultRequest) =>
    appCommand({ action: "drive-result", ...input }),
  setDriveConfirmState: (input: AppLiveDriveConfirmStateRequest) =>
    appCommand({ action: "drive-confirm-state", ...input }),
  stopDrive: (tabId: string) => appCommand({ action: "drive-stop", tabId }),
  readDriveTrace: (tabId: string) => appCommand({ action: "drive-trace-read", tabId }),
  clearDriveTrace: (tabId: string) => appCommand({ action: "drive-trace-clear", tabId }),
  abortAiRun: (input: AbortAppAiRunRequest) => appCommand({ action: "ai-abort", ...input }),
  invokeCapability: invokeAppCapability,
  subscribeEvents: subscribeAppEvents,
  onEvent: onAppEvent,
} as const;
