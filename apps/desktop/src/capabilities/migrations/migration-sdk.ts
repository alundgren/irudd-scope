// VFS-only runtime SDK bundled as `dist/ui-sdk/migration.js` and mapped as both
// `@scope/migration` and `@scope/app` inside the hidden sandboxed migration iframe.
// Every non-VFS capability fails immediately with an isolation error.

import { FileError, isFileErrorReason } from "../vfs/paths.ts";
import type {
  VfsApplyResult,
  VfsEntry,
  VfsOp,
  VfsReadRangeResult,
  VfsReadResult,
  VfsRef,
  VfsSnapshot,
} from "../vfs/types.ts";

export { FileError };

const channel =
  document.querySelector<HTMLMetaElement>('meta[name="scope-channel"]')?.content || undefined;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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
      const msg = typeof data.error === "string" ? data.error : "VFS migration call failed.";
      if (isFileErrorReason(data.code)) {
        entry.reject(new FileError(data.code, typeof data.path === "string" ? data.path : "", msg));
      } else {
        entry.reject(new Error(msg));
      }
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

function toBytes(input: Uint8Array | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new FileError("InvalidOperation", "", "Expected Uint8Array or ArrayBuffer.");
}

function normalizeReadBytes(raw: Uint8Array | ArrayBuffer): Uint8Array {
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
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

export const vfs = Object.freeze({
  async stat(ref: VfsRef): Promise<VfsEntry> {
    return callVfs<VfsEntry>("stat", { ref });
  },
  async list(ref: VfsRef = "/"): Promise<VfsEntry[]> {
    return callVfs<VfsEntry[]>("list", { ref });
  },
  async walk(ref: VfsRef = "/"): Promise<VfsEntry[]> {
    return callVfs<VfsEntry[]>("walk", { ref });
  },
  async readBytes(ref: VfsRef, limit?: number): Promise<Uint8Array> {
    const res = await callVfs<VfsReadResult>("read", {
      ref,
      ...(limit !== undefined ? { limit } : {}),
    });
    return normalizeReadBytes(res.bytes);
  },
  async readText(ref: VfsRef, limit?: number): Promise<string> {
    const bytes = await vfs.readBytes(ref, limit);
    return textDecoder.decode(bytes);
  },
  async readRange(ref: VfsRef, start: number, length: number): Promise<VfsReadRangeResult> {
    const res = await callVfs<VfsReadRangeResult>("readRange", { ref, start, length });
    return { ...res, bytes: normalizeReadBytes(res.bytes) };
  },
  async writeBytes(
    ref: VfsRef,
    bytes: Uint8Array | ArrayBuffer,
    options: { ifVersion?: number | null; parents?: boolean } = {},
  ): Promise<VfsEntry> {
    const payload = toBytes(bytes);
    return callVfs<VfsEntry>("write", {
      ref,
      bytes: payload,
      ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
      parents: Boolean(options.parents),
    });
  },
  async writeText(
    ref: VfsRef,
    text: string,
    options: { ifVersion?: number | null; parents?: boolean } = {},
  ): Promise<VfsEntry> {
    return vfs.writeBytes(ref, textEncoder.encode(String(text)), options);
  },
  async mkdir(path: string, options: { parents?: boolean } = {}): Promise<VfsEntry> {
    return callVfs<VfsEntry>("mkdir", { path, parents: Boolean(options.parents) });
  },
  async rename(ref: VfsRef, name: string): Promise<VfsEntry> {
    return callVfs<VfsEntry>("rename", { ref, name });
  },
  async move(
    ref: VfsRef,
    to: string,
    options: { overwrite?: boolean; parents?: boolean } = {},
  ): Promise<VfsEntry> {
    return callVfs<VfsEntry>("move", {
      ref,
      to,
      overwrite: Boolean(options.overwrite),
      parents: Boolean(options.parents),
    });
  },
  async copy(
    ref: VfsRef,
    to: string,
    options: { overwrite?: boolean; parents?: boolean } = {},
  ): Promise<VfsEntry> {
    return callVfs<VfsEntry>("copy", {
      ref,
      to,
      overwrite: Boolean(options.overwrite),
      parents: Boolean(options.parents),
    });
  },
  async remove(
    ref: VfsRef,
    options: { recursive?: boolean; ifVersion?: number } = {},
  ): Promise<void> {
    await callVfs("remove", {
      ref,
      recursive: Boolean(options.recursive),
      ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
    });
  },
  async apply(ops: readonly VfsOp[]): Promise<VfsApplyResult> {
    return callVfs<VfsApplyResult>("apply", { ops });
  },
  async snapshot(): Promise<VfsSnapshot> {
    return callVfs<VfsSnapshot>("snapshot", {});
  },
});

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
