import { parseHttpUrl, type AppSdkRpc } from "./rpc.ts";

function safeDecodeFragment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function scrollToHash(rawHref: string): void {
  const fragment = rawHref.slice(1);
  if (!fragment) {
    window.scrollTo({ top: 0 });
    return;
  }
  const targetId = safeDecodeFragment(fragment);
  const el =
    document.getElementById(targetId) ?? document.querySelector(`[name="${CSS.escape(targetId)}"]`);
  if (el) el.scrollIntoView();
}

function findAnchor(event: Event): HTMLAnchorElement | null {
  for (const node of event.composedPath()) {
    if (node instanceof HTMLAnchorElement && node.hasAttribute("href")) return node;
  }
  const target = event.target instanceof Element ? event.target : null;
  return target?.closest<HTMLAnchorElement>("a[href]") ?? null;
}

function resolvePreviewHref(anchor: HTMLAnchorElement | null): string | null {
  if (!anchor) return null;
  const rawHref = anchor.getAttribute("href");
  if (!rawHref || rawHref.startsWith("#")) return null;
  const parsed = parseHttpUrl(rawHref);
  if (!parsed || parsed.username || parsed.password || parsed.href.length > 8192) return null;
  return parsed.href;
}

function installAnchorInterception(onExternalHref?: (href: string) => void): void {
  const intercept = (event: MouseEvent, allowedButton: number) => {
    if (event.defaultPrevented || event.button !== allowedButton) return;
    const anchor = findAnchor(event);
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href");
    if (!rawHref) return;

    if (rawHref.startsWith("#")) {
      event.preventDefault();
      scrollToHash(rawHref);
      return;
    }

    if (!onExternalHref) return;

    const parsed = parseHttpUrl(rawHref);
    if (!parsed) return;
    event.preventDefault();
    onExternalHref(parsed.href);
  };

  // Capture-phase interception keeps sandboxed srcdoc frames alive for `#hash` links
  // (which otherwise resolve against scope://app and hit CSP) and routes external links
  // (including target="_blank", which sandbox otherwise silently drops) over the channel.
  document.addEventListener("click", (event) => intercept(event, 0), true);
  document.addEventListener("auxclick", (event) => intercept(event, 1), true);
}

export function createLiveExternalLinks(rpc: AppSdkRpc): {
  readonly openExternal: (url: string) => Promise<{ url: string; preview?: boolean }>;
} {
  async function openExternal(url: string): Promise<{ url: string; preview?: boolean }> {
    return rpc.callCapability<{ url: string }>("external-links", "open", { url });
  }

  installAnchorInterception((href) => {
    void openExternal(href).catch(() => {});
  });

  let hoveredPreviewHref: string | null = null;
  let focusedPreviewHref: string | null = null;
  let lastPostedPreviewHref: string | null = null;

  const syncLinkPreview = () => {
    const next = hoveredPreviewHref ?? focusedPreviewHref;
    if (next === lastPostedPreviewHref) return;
    lastPostedPreviewHref = next;
    rpc.post({ type: "scope:link-preview", href: next });
  };

  document.addEventListener(
    "mouseover",
    (event) => {
      hoveredPreviewHref = resolvePreviewHref(findAnchor(event));
      syncLinkPreview();
    },
    true,
  );
  document.addEventListener(
    "mouseout",
    (event) => {
      const related =
        event.relatedTarget instanceof Element
          ? event.relatedTarget.closest<HTMLAnchorElement>("a[href]")
          : null;
      hoveredPreviewHref = resolvePreviewHref(related);
      syncLinkPreview();
    },
    true,
  );
  document.addEventListener(
    "focusin",
    (event) => {
      focusedPreviewHref = resolvePreviewHref(findAnchor(event));
      syncLinkPreview();
    },
    true,
  );
  document.addEventListener(
    "focusout",
    (event) => {
      const related =
        event.relatedTarget instanceof Element
          ? event.relatedTarget.closest<HTMLAnchorElement>("a[href]")
          : null;
      focusedPreviewHref = resolvePreviewHref(related);
      syncLinkPreview();
    },
    true,
  );
  document.addEventListener(
    "scroll",
    () => {
      if (hoveredPreviewHref !== null) {
        hoveredPreviewHref = null;
        syncLinkPreview();
      }
    },
    true,
  );
  window.addEventListener("blur", () => {
    hoveredPreviewHref = null;
    focusedPreviewHref = null;
    syncLinkPreview();
  });
  window.addEventListener("pagehide", () => {
    hoveredPreviewHref = null;
    focusedPreviewHref = null;
    syncLinkPreview();
  });

  const nativeOpen = window.open.bind(window);
  window.open = (url?: string | URL, target?: string, features?: string) => {
    if (url !== undefined) {
      const parsed = parseHttpUrl(String(url));
      if (parsed) {
        void openExternal(parsed.href).catch(() => {});
        return null;
      }
    }
    return nativeOpen(url, target, features);
  };

  return { openExternal };
}

export function createPreviewExternalLinks(): {
  readonly openExternal: (url: string) => Promise<{ url: string; preview?: boolean }>;
} {
  // Only live app frames route link clicks through the capability channel; Canvas prototypes
  // stay in preview mode and fall through to the workspace external-links handler.
  installAnchorInterception();

  async function openExternal(url: string): Promise<{ url: string; preview?: boolean }> {
    const parsed = parseHttpUrl(String(url ?? ""));
    if (!parsed || parsed.username || parsed.password) {
      throw new Error("External links must use HTTP or HTTPS without embedded credentials.");
    }
    return { url: parsed.href, preview: true };
  }

  return { openExternal };
}
