import { useEffect, useRef, useSyncExternalStore, type RefObject } from "react";
import {
  appFrameName,
  AppFrameSession,
  grantBooleanMap,
  type AppFloatingWindow,
  type AppFrameSessionSnapshot,
  type AppLinkPreview,
} from "./frame-session.ts";

export {
  appFrameName,
  AppFrameSession,
  grantBooleanMap,
  type AppFloatingWindow,
  type AppFrameSessionSnapshot,
  type AppLinkPreview,
};

export function useAppCapabilitiesHost({
  tabId,
  mainFrame,
  mainChannel,
  mainFrameMounted = true,
  active,
  onScreenChange,
}: {
  tabId: string;
  mainFrame: RefObject<HTMLIFrameElement | null>;
  mainChannel: string;
  mainFrameMounted?: boolean;
  active?: boolean;
  onScreenChange?: (screen: string) => void;
}) {
  const sessionRef = useRef<AppFrameSession | null>(null);
  if (!sessionRef.current || sessionRef.current.tabId !== tabId) {
    sessionRef.current = new AppFrameSession(tabId);
  }
  const session = sessionRef.current;

  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  useEffect(() => {
    session.setOnScreenChange(onScreenChange);
  }, [session, onScreenChange]);

  useEffect(() => {
    session.start();
    return () => session.dispose();
  }, [session]);

  useEffect(() => {
    if (!mainFrameMounted) {
      session.unmountMainFrame(undefined, { closeWindows: true });
      return;
    }
    session.mountMainFrame(mainChannel, () => mainFrame.current);
    return () => {
      session.unmountMainFrame(mainChannel);
    };
  }, [session, mainChannel, mainFrame, mainFrameMounted]);

  useEffect(() => {
    if (active !== undefined) {
      session.setActive(active);
    }
  }, [session, active]);

  return {
    snapshot: state.capabilities,
    applySnapshot: session.applySnapshot,
    windows: state.windows,
    linkToast: state.linkToast,
    dismissLinkToast: session.dismissLinkToast,
    linkPreview: state.linkPreview,
    runtimeErrors: state.runtimeErrors,
    clearRuntimeErrors: session.clearRuntimeErrors,
    activeDrive: state.activeDrive,
    stopDrive: session.stopDrive,
    driveConfirmation: state.driveConfirmation,
    resolveDriveConfirmation: session.resolveDriveConfirmation,
    driveTrace: state.driveTrace,
    clearDriveTrace: session.clearDriveTrace,
    driveCompleteVersion: state.driveCompleteVersion,
    mainFrameReadyVersion: state.mainFrameReadyVersion,
    requestSnapshot: session.requestSnapshot,
    confirmation: state.confirmation,
    resolveConfirmation: session.resolveConfirmation,
    onMainFrameLoad: session.onMainFrameLoad,
    attachWindowFrame: session.attachWindowFrame,
    focusWindow: session.focusWindow,
    closeWindow: session.closeWindow,
    navigateScreen: session.navigateScreen,
  };
}
