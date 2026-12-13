import { deepFreeze, readJsonScript, type AppSdkRpc } from "./rpc.ts";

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

export type AppWindowsClient = Readonly<{
  window: AppWindowContext;
  open(options: OpenWindowOptions): Promise<{ id: string; preview?: boolean }>;
  close(id?: string): Promise<void>;
  broadcast(value: unknown): Promise<void>;
  watch(listener: (message: AppWindowMessage) => void): () => void;
}>;

function readWindowContext(): AppWindowContext {
  const raw = readJsonScript<AppWindowContext>("scope-window-context", {
    id: "main",
    openerId: null,
    context: null,
  });
  return deepFreeze({
    id: typeof raw?.id === "string" ? raw.id : "main",
    openerId: typeof raw?.openerId === "string" ? raw.openerId : null,
    context: raw?.context ?? null,
  });
}

function validateOpenOptions(options: OpenWindowOptions): void {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("Window open options must be an object naming a saved screen.");
  }
  if ("html" in options) {
    throw new Error("App windows open saved screens by name and do not accept raw HTML.");
  }
}

export function createLiveWindows(rpc: AppSdkRpc): AppWindowsClient {
  const windowContext = readWindowContext();

  const client: AppWindowsClient = Object.freeze({
    window: windowContext,
    async open(options: OpenWindowOptions): Promise<{ id: string; preview?: boolean }> {
      validateOpenOptions(options);
      return rpc.callCapability<{ id: string }>("windows", "open", options);
    },
    async close(id: string = windowContext.id): Promise<void> {
      await rpc.callCapability("windows", "close", { id });
    },
    async broadcast(value: unknown): Promise<void> {
      await rpc.callCapability("windows", "broadcast", { value });
    },
    watch(listener: (message: AppWindowMessage) => void): () => void {
      return rpc.onWindowMessage(listener);
    },
  });

  if (windowContext.openerId !== null) {
    window.addEventListener("focus", () => rpc.post({ type: "scope:window-focus" }));
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      setTimeout(() => {
        if (!event.defaultPrevented && document.hasFocus()) {
          event.preventDefault();
          void client.close().catch(() => {});
        }
      }, 0);
    });
  }

  return client;
}

export function createPreviewWindows(): AppWindowsClient {
  const windowContext = readWindowContext();
  const messageWatchers = new Set<(message: AppWindowMessage) => void>();

  return Object.freeze({
    window: windowContext,
    async open(options: OpenWindowOptions): Promise<{ id: string; preview?: boolean }> {
      validateOpenOptions(options);
      return { id: "preview-window", preview: true };
    },
    async close(): Promise<void> {},
    async broadcast(value: unknown): Promise<void> {
      const cloned = JSON.parse(JSON.stringify(value ?? null)) as unknown;
      for (const watcher of messageWatchers) {
        try {
          watcher({ senderId: windowContext.id, value: cloned });
        } catch (error) {
          console.error(error);
        }
      }
    },
    watch(listener: (message: AppWindowMessage) => void): () => void {
      messageWatchers.add(listener);
      return () => {
        messageWatchers.delete(listener);
      };
    },
  });
}
