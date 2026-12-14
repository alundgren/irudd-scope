import { app, BrowserWindow, type WebContents, type WebFrameMain } from "electron";
import {
  DEFAULT_EXTERNAL_LINK_POLICY,
  evaluateExternalLinkPolicy,
  EXTERNAL_LINK_POLICIES,
  formatLinkPreviewHost,
  inspectExternalLinkUrl,
  LONG_URL_WARNING_CHARS,
  matchesAllowedDomain,
  MAX_ALLOWED_LINK_DOMAINS,
  MAX_DOMAIN_LENGTH,
  MAX_EXTERNAL_URL_LENGTH,
  MAX_LINK_PREVIEW_HOST_CHARS,
  normalizeAllowedDomain,
  parseAllowedDomainsText,
  parseExternalLinksConfig,
  readExternalLinksConfig,
  stripBidiControlChars,
  validateExternalUrl,
  type AppExternalLinksConfig,
  type EffectiveExternalLinksConfig,
  type ExternalLinkConfirmationReason,
  type ExternalLinkPolicy,
  type ExternalLinkPolicyDecision,
  type ParsedExternalLinkDisplay,
} from "./external-links-config.ts";

export {
  DEFAULT_EXTERNAL_LINK_POLICY,
  evaluateExternalLinkPolicy,
  EXTERNAL_LINK_POLICIES,
  formatLinkPreviewHost,
  inspectExternalLinkUrl,
  LONG_URL_WARNING_CHARS,
  matchesAllowedDomain,
  MAX_ALLOWED_LINK_DOMAINS,
  MAX_DOMAIN_LENGTH,
  MAX_EXTERNAL_URL_LENGTH,
  MAX_LINK_PREVIEW_HOST_CHARS,
  normalizeAllowedDomain,
  parseAllowedDomainsText,
  parseExternalLinksConfig,
  readExternalLinksConfig,
  stripBidiControlChars,
  validateExternalUrl,
  type AppExternalLinksConfig,
  type EffectiveExternalLinksConfig,
  type ExternalLinkConfirmationReason,
  type ExternalLinkPolicy,
  type ExternalLinkPolicyDecision,
  type ParsedExternalLinkDisplay,
};

/**
 * Checks whether a non-HTTP(S) navigation from a srcdoc iframe resolved a `#hash`
 * anchor against the host window's URL instead of the iframe document.
 */
export function isHostHashNavigation(url: URL, mainFrameUrl: string): boolean {
  let host: URL;
  try {
    host = new URL(mainFrameUrl);
  } catch {
    return false;
  }
  return (
    url.protocol === host.protocol &&
    url.host === host.host &&
    url.pathname === host.pathname &&
    url.search === host.search &&
    url.href.includes("#")
  );
}

/**
 * Finds the unique direct-child `about:srcdoc` frame inside `window` matching `frameName`.
 * Searching only direct children prevents nested iframes inside an app from shadowing `window.name`.
 */
export function findSrcdocFrame(window: BrowserWindow, frameName: string): WebFrameMain | null {
  const candidates = window.webContents.mainFrame.frames.filter(
    (frame) => frame.name === frameName && frame.url.startsWith("about:srcdoc"),
  );
  return candidates.length === 1 ? candidates[0]! : null;
}

export type BurstRateLimiter = {
  allow: (key: string, now?: number) => boolean;
  clear: (key: string) => void;
  clearAll: () => void;
};

/**
 * Per-key sliding-window burst limiter for capability calls such as external links.
 */
export function createBurstRateLimiter({
  maxBurst,
  windowMs,
}: {
  maxBurst: number;
  windowMs: number;
}): BurstRateLimiter {
  const history = new Map<string, number[]>();
  return {
    allow(key: string, now = Date.now()) {
      const cutoff = now - windowMs;
      const recent = (history.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
      if (recent.length >= maxBurst) {
        history.set(key, recent);
        return false;
      }
      recent.push(now);
      history.set(key, recent);
      return true;
    },
    clear(key: string) {
      history.delete(key);
    },
    clearAll() {
      history.clear();
    },
  };
}

function destroyPopup(contents: WebContents) {
  // Modifier clicks can navigate before the popup window finishes construction.
  setImmediate(() => {
    if (!contents.isDestroyed()) BrowserWindow.fromWebContents(contents)?.destroy();
  });
}

function resolveRegistered<T>(
  frames: ReadonlyMap<number, T>,
  frame: WebFrameMain | null | undefined,
): T | undefined {
  let current = frame;
  while (current) {
    const found = frames.get(current.frameTreeNodeId);
    if (found) return found;
    current = current.parent;
  }
  return undefined;
}

export type DirectChildFrameTracker = {
  /** Returns the recorded initial name for `frame` or its direct-child ancestor. */
  resolveName: (frame: WebFrameMain | null | undefined) => string | undefined;
  /** Finds the unique live direct-child `about:srcdoc` frame whose initial name matches `frameName`. */
  findSrcdocFrame: (frameName: string) => WebFrameMain | null;
  prune: () => void;
  dispose: () => void;
};

/**
 * Records direct child frames of `window` whose initial name starts with `prefix`
 * at `frame-created` time, before any in-frame script can mutate `window.name`.
 */
export function createDirectChildFrameTracker(
  window: BrowserWindow,
  prefix: string,
): DirectChildFrameTracker {
  const initialNames = new Map<number, string>();
  const contents = window.webContents;

  const prune = () => {
    if (window.isDestroyed() || contents.isDestroyed()) {
      initialNames.clear();
      return;
    }
    const liveIds = new Set(contents.mainFrame.frames.map((frame) => frame.frameTreeNodeId));
    for (const nodeId of initialNames.keys()) {
      if (!liveIds.has(nodeId)) initialNames.delete(nodeId);
    }
  };

  if (!window.isDestroyed() && !contents.isDestroyed()) {
    for (const frame of contents.mainFrame.frames) {
      if (!frame.isDestroyed() && frame.name.startsWith(prefix)) {
        initialNames.set(frame.frameTreeNodeId, frame.name);
      }
    }
  }

  const onFrameCreated = (_event: Electron.Event, details: Electron.FrameCreatedDetails) => {
    if (window.isDestroyed() || contents.isDestroyed()) return;
    const frame = details.frame;
    if (!frame || frame.isDestroyed()) return;
    prune();
    if (
      frame.parent?.frameTreeNodeId === contents.mainFrame.frameTreeNodeId &&
      frame.name.startsWith(prefix) &&
      !initialNames.has(frame.frameTreeNodeId)
    ) {
      initialNames.set(frame.frameTreeNodeId, frame.name);
    }
  };

  const cleanup = () => {
    if (!contents.isDestroyed()) {
      contents.removeListener("frame-created", onFrameCreated);
      contents.removeListener("destroyed", cleanup);
    }
    initialNames.clear();
  };

  if (!window.isDestroyed() && !contents.isDestroyed()) {
    contents.on("frame-created", onFrameCreated);
    contents.once("destroyed", cleanup);
  }

  return {
    resolveName(frame) {
      let current = frame;
      while (current && !current.isDestroyed()) {
        const recorded = initialNames.get(current.frameTreeNodeId);
        if (recorded) return recorded;
        current = current.parent;
      }
      return undefined;
    },
    findSrcdocFrame(frameName) {
      if (window.isDestroyed() || contents.isDestroyed()) return null;
      prune();
      const candidates = contents.mainFrame.frames.filter(
        (frame) =>
          !frame.isDestroyed() &&
          initialNames.get(frame.frameTreeNodeId) === frameName &&
          frame.url.startsWith("about:srcdoc"),
      );
      return candidates.length === 1 ? candidates[0]! : null;
    },
    prune,
    dispose: cleanup,
  };
}

export type FrameNavigationWatcherOptions<T> =
  | {
      mode: "redirect-http";
      onHttpNavigation: (registered: T, url: URL) => void;
    }
  | {
      mode: "block-all";
      trackedFrames?: DirectChildFrameTracker;
      onBlockedNavigation: (registered: T, rawUrl: string) => void;
      onBlockedUnregistered?: (frameName: string, rawUrl: string) => void;
    };

/**
 * Watches `will-frame-navigate` across the main window and any popup WebContents
 * for registered srcdoc frames.
 * - `redirect-http` mode (used by github-workspace and pull-requests) rewrites host-resolved
 *   `#hash` links back to the frame and redirects HTTP(S) navigations to `onHttpNavigation`.
 * - `block-all` mode (used by sandboxed app frames) cancels every non-`about:srcdoc` navigation.
 */
export function createFrameNavigationWatcher<T>(
  window: BrowserWindow,
  frames: ReadonlyMap<number, T>,
  options: FrameNavigationWatcherOptions<T>,
) {
  const watching = new Map<WebContents, () => void>();

  function handleBlockAll(
    event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>,
    contents: WebContents,
    registered: T,
  ) {
    if (event.url.startsWith("about:srcdoc")) return;
    event.preventDefault();
    if (contents !== window.webContents) destroyPopup(contents);
    if (options.mode === "block-all") options.onBlockedNavigation(registered, event.url);
  }

  function handleRedirectHttp(
    event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>,
    contents: WebContents,
    source: WebFrameMain,
    registered: T,
  ) {
    let url: URL;
    try {
      url = new URL(event.url);
    } catch {
      return;
    }
    if (!["http:", "https:"].includes(url.protocol)) {
      if (
        contents !== window.webContents ||
        !isHostHashNavigation(url, window.webContents.mainFrame.url)
      ) {
        return;
      }
      event.preventDefault();
      void source
        .executeJavaScript(`location.hash = ${JSON.stringify(url.hash || "#")}`)
        .catch(() => {});
      return;
    }
    event.preventDefault();
    if (contents !== window.webContents) destroyPopup(contents);
    if (options.mode === "redirect-http") options.onHttpNavigation(registered, url);
  }

  function watch(contents: WebContents) {
    if (watching.has(contents)) return;
    const navigate = (event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>) => {
      const source = event.initiator ?? event.frame;
      const registered =
        resolveRegistered(frames, event.initiator) ?? resolveRegistered(frames, event.frame);
      if (registered) {
        if (options.mode === "block-all") {
          handleBlockAll(event, contents, registered);
        } else if (source) {
          handleRedirectHttp(event, contents, source, registered);
        }
        return;
      }
      if (options.mode === "block-all" && options.trackedFrames && !window.isDestroyed()) {
        const matchedName =
          options.trackedFrames.resolveName(event.initiator) ??
          options.trackedFrames.resolveName(event.frame);
        if (matchedName && !event.url.startsWith("about:srcdoc")) {
          event.preventDefault();
          if (contents !== window.webContents) destroyPopup(contents);
          options.onBlockedUnregistered?.(matchedName, event.url);
        }
      }
    };
    const cleanup = () => {
      contents.removeListener("will-frame-navigate", navigate);
      contents.removeListener("destroyed", cleanup);
      watching.delete(contents);
    };
    watching.set(contents, cleanup);
    contents.on("will-frame-navigate", navigate);
    contents.once("destroyed", cleanup);
  }

  const created = (_event: Electron.Event, contents: WebContents) => watch(contents);
  app?.on("web-contents-created", created);
  watch(window.webContents);

  return {
    dispose() {
      app?.removeListener("web-contents-created", created);
      for (const cleanup of watching.values()) cleanup();
    },
  };
}
