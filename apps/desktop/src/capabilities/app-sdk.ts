// Runtime SDK imported as `@scope/app` through the sandboxed frame's import map.
// Communicates with the host over postMessage stamped with the per-mount `channel` nonce.

export type AppWindowContext = {
  readonly id: string;
  readonly openerId: string | null;
  readonly context: unknown;
};

export type AppWindowMessage = {
  readonly senderId: string;
  readonly value: unknown;
};

export type OpenWindowOptions = {
  readonly screen: string;
  readonly title?: string;
  readonly context?: unknown;
};

const channel =
  document.querySelector<HTMLMetaElement>('meta[name="scope-channel"]')?.content || undefined;

export const isPreview =
  document.querySelector<HTMLMetaElement>('meta[name="scope-preview"]')?.content === "1";

function readJsonScript<T>(id: string, fallback: T): T {
  const el = document.getElementById(id);
  if (!el?.textContent) return fallback;
  try {
    return JSON.parse(el.textContent) as T;
  } catch {
    return fallback;
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

const rawWindowContext = readJsonScript<AppWindowContext>("scope-window-context", {
  id: "main",
  openerId: null,
  context: null,
});

const windowContext: AppWindowContext = deepFreeze({
  id: typeof rawWindowContext?.id === "string" ? rawWindowContext.id : "main",
  openerId: typeof rawWindowContext?.openerId === "string" ? rawWindowContext.openerId : null,
  context: rawWindowContext?.context ?? null,
});

let currentGrants: Record<string, boolean> = readJsonScript<Record<string, boolean>>(
  "scope-capabilities-init",
  {},
);

const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
const messageWatchers = new Set<(message: AppWindowMessage) => void>();
const grantWatchers = new Set<(grants: Record<string, boolean>) => void>();

function post(message: Record<string, unknown>) {
  if (window.parent !== window && channel) {
    window.parent.postMessage({ ...message, channel }, "*");
  }
}

function callCapability<T>(capability: string, method: string, args: unknown): Promise<T> {
  if (!channel || window.parent === window) {
    return Promise.reject(new Error("Capability host is not available."));
  }
  const id = crypto.randomUUID();
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    try {
      post({ type: "scope:capability-call", id, capability, method, args });
    } catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error("Could not send capability call."));
    }
  });
}

function handleHostMessage(event: MessageEvent) {
  if (event.source !== window.parent || window.parent === window) return;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== "object" || !channel || data.channel !== channel) return;

  if (data.type === "scope:capability-result" && typeof data.id === "string") {
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.ok) entry.resolve(data.result);
    else {
      const errorMessage = typeof data.error === "string" ? data.error : "Capability call failed.";
      entry.reject(new Error(errorMessage));
    }
    return;
  }

  if (data.type === "scope:window-message" && data.message && typeof data.message === "object") {
    const message = data.message as AppWindowMessage;
    for (const watcher of messageWatchers) {
      try {
        watcher(message);
      } catch (error) {
        console.error(error);
      }
    }
    return;
  }

  if (data.type === "scope:capability-grants" && data.grants && typeof data.grants === "object") {
    currentGrants = { ...(data.grants as Record<string, boolean>) };
    const snapshot = { ...currentGrants };
    for (const watcher of grantWatchers) {
      try {
        watcher(snapshot);
      } catch (error) {
        console.error(error);
      }
    }
  }
}

window.addEventListener("message", handleHostMessage);

export const capabilities = Object.freeze({
  list: (): Record<string, boolean> => ({ ...currentGrants }),
  has: (id: string): boolean => Boolean(currentGrants[id]),
  watch(listener: (grants: Record<string, boolean>) => void): () => void {
    grantWatchers.add(listener);
    try {
      listener({ ...currentGrants });
    } catch (error) {
      console.error(error);
    }
    return () => {
      grantWatchers.delete(listener);
    };
  },
});

function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw, "about:blank");
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

export async function openExternal(url: string): Promise<{ url: string; preview?: boolean }> {
  if (isPreview) {
    const parsed = parseHttpUrl(String(url ?? ""));
    if (!parsed || parsed.username || parsed.password) {
      throw new Error("External links must use HTTP or HTTPS without embedded credentials.");
    }
    return { url: parsed.href, preview: true };
  }
  return callCapability<{ url: string }>("external-links", "open", { url });
}

export const windows = Object.freeze({
  window: windowContext,
  async open(options: OpenWindowOptions): Promise<{ id: string; preview?: boolean }> {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new Error("Window open options must be an object naming a saved screen.");
    }
    if ("html" in options) {
      throw new Error("App windows open saved screens by name and do not accept raw HTML.");
    }
    if (isPreview) {
      return { id: "preview-window", preview: true };
    }
    return callCapability<{ id: string }>("windows", "open", options);
  },
  async close(id: string = windowContext.id): Promise<void> {
    if (isPreview) return;
    await callCapability("windows", "close", { id });
  },
  async broadcast(value: unknown): Promise<void> {
    if (isPreview) {
      const cloned = JSON.parse(JSON.stringify(value ?? null)) as unknown;
      for (const watcher of messageWatchers) {
        try {
          watcher({ senderId: windowContext.id, value: cloned });
        } catch (error) {
          console.error(error);
        }
      }
      return;
    }
    await callCapability("windows", "broadcast", { value });
  },
  watch(listener: (message: AppWindowMessage) => void): () => void {
    messageWatchers.add(listener);
    return () => {
      messageWatchers.delete(listener);
    };
  },
});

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

function findAnchor(event: MouseEvent): HTMLAnchorElement | null {
  for (const node of event.composedPath()) {
    if (node instanceof HTMLAnchorElement && node.hasAttribute("href")) return node;
  }
  const target = event.target instanceof Element ? event.target : null;
  return target?.closest<HTMLAnchorElement>("a[href]") ?? null;
}

function interceptAnchorEvent(event: MouseEvent, allowedButton: number) {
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

  // Only live app frames route link clicks through the capability channel; Canvas prototypes
  // stay in preview mode and fall through to the workspace external-links handler.
  if (isPreview) return;

  const parsed = parseHttpUrl(rawHref);
  if (!parsed) return;
  event.preventDefault();
  void openExternal(parsed.href).catch(() => {});
}

// Capture-phase interception keeps sandboxed srcdoc frames alive for `#hash` links
// (which otherwise resolve against scope://app and hit CSP) and routes external links
// (including target="_blank", which sandbox otherwise silently drops) over the channel.
document.addEventListener("click", (event) => interceptAnchorEvent(event, 0), true);
document.addEventListener("auxclick", (event) => interceptAnchorEvent(event, 1), true);

if (!isPreview) {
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
}

if (windowContext.openerId !== null) {
  window.addEventListener("focus", () => post({ type: "scope:window-focus" }));
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    setTimeout(() => {
      if (!event.defaultPrevented && document.hasFocus()) {
        event.preventDefault();
        void windows.close().catch(() => {});
      }
    }, 0);
  });
}
