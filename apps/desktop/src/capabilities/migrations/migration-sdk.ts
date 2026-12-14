// VFS-only runtime SDK bundled as `dist/ui-sdk/migration.js` and mapped as both
// `@scope/migration` and `@scope/app` inside the hidden sandboxed migration iframe.
// Every non-VFS capability fails immediately with an isolation error.

import { createVfsClient, reconstructVfsError } from "../vfs/client.ts";
import { FileError } from "../vfs/paths.ts";

export { FileError };

const channel =
  document.querySelector<HTMLMetaElement>('meta[name="scope-channel"]')?.content || undefined;

const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();

let finished = false;

function post(message: Record<string, unknown>) {
  if (window.parent !== window && channel) {
    window.parent.postMessage({ ...message, channel }, "*");
  }
}

function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message || value.name;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? "Unknown migration error.";
  } catch {
    return "Unknown migration error.";
  }
}

function finishError(message: string) {
  if (finished) return;
  finished = true;
  post({ type: "migration:error", message });
}

function finishDone() {
  if (finished) return;
  finished = true;
  post({ type: "migration:done" });
}

window.addEventListener("error", (event) => {
  finishError(event.message || errorMessage(event.error));
});

window.addEventListener("unhandledrejection", (event) => {
  finishError(errorMessage(event.reason));
});

window.addEventListener(
  "error",
  (event) => {
    const target = event.target;
    if (target instanceof HTMLScriptElement) {
      finishError(
        target.src ? `Could not load script ${target.src}.` : "Migration script failed to load.",
      );
    }
  },
  true,
);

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
      entry.reject(reconstructVfsError(data, "VFS migration call failed."));
    }
  }
}

window.addEventListener("message", handleHostMessage);

function callVfs<T>(method: string, args: unknown): Promise<T> {
  if (!channel || window.parent === window) {
    return Promise.reject(new Error("Migration host is not available."));
  }
  const id = crypto.randomUUID();
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    try {
      post({ type: "scope:capability-call", id, capability: "vfs", method, args });
    } catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error("Could not send VFS migration call."));
    }
  });
}

function isolatedError(capability: string): Error {
  return new Error(
    `Capability "${capability}" is not available during data migrations (VFS-only isolation).`,
  );
}

export const isPreview = false;

export const capabilities = Object.freeze({
  list: (): Record<string, boolean> => ({ vfs: true }),
  has: (id: string): boolean => id === "vfs",
  watch: () => () => {},
});

export async function openExternal(_url: string): Promise<never> {
  throw isolatedError("external-links");
}

export const windows = Object.freeze({
  window: Object.freeze({ id: "migration", openerId: null, context: null }),
  async open(): Promise<never> {
    throw isolatedError("windows");
  },
  async close(): Promise<never> {
    throw isolatedError("windows");
  },
  async broadcast(): Promise<never> {
    throw isolatedError("windows");
  },
  watch(): never {
    throw isolatedError("windows");
  },
});

export const githubWorkspace = Object.freeze({
  async snapshot(): Promise<never> {
    throw isolatedError("github-workspace");
  },
  watch(): never {
    throw isolatedError("github-workspace");
  },
  async sync(): Promise<never> {
    throw isolatedError("github-workspace");
  },
  async prDetail(): Promise<never> {
    throw isolatedError("github-workspace");
  },
  async loadPrDetails(): Promise<never> {
    throw isolatedError("github-workspace");
  },
  async issueDetail(): Promise<never> {
    throw isolatedError("github-workspace");
  },
});

export const vfs = Object.freeze(createVfsClient(callVfs));

export async function runMigration(
  migrateFn: ((vfsApi: typeof vfs) => unknown) | undefined,
): Promise<void> {
  if (typeof migrateFn !== "function") {
    finishError("Migration script must export a migrate(vfs) function.");
    return;
  }
  try {
    await migrateFn(vfs);
    finishDone();
  } catch (error) {
    finishError(errorMessage(error));
  }
}
