import { FileError, isFileErrorReason } from "./paths.ts";
import type {
  VfsApplyResult,
  VfsEntry,
  VfsOp,
  VfsReadRangeResult,
  VfsReadResult,
  VfsRef,
  VfsSnapshot,
} from "./types.ts";

export type VfsWriteOptions = {
  readonly ifVersion?: number | null;
  readonly parents?: boolean;
};

export type VfsMkdirOptions = {
  readonly parents?: boolean;
};

export type VfsMoveOptions = {
  readonly overwrite?: boolean;
  readonly parents?: boolean;
};

export type VfsRemoveOptions = {
  readonly recursive?: boolean;
  readonly ifVersion?: number;
};

export type VfsBlobUrl = {
  readonly url: string;
  readonly revoke: () => void;
};

export type VfsCallTransport = <T>(method: string, args: unknown) => Promise<T>;

export type VfsCoreClient = {
  stat(ref: VfsRef): Promise<VfsEntry>;
  list(ref?: VfsRef): Promise<VfsEntry[]>;
  walk(ref?: VfsRef): Promise<VfsEntry[]>;
  readBytes(ref: VfsRef, limit?: number): Promise<Uint8Array>;
  readText(ref: VfsRef, limit?: number): Promise<string>;
  readRange(ref: VfsRef, start: number, length: number): Promise<VfsReadRangeResult>;
  writeBytes(
    ref: VfsRef,
    bytes: Uint8Array | ArrayBuffer,
    options?: VfsWriteOptions,
  ): Promise<VfsEntry>;
  writeText(ref: VfsRef, text: string, options?: VfsWriteOptions): Promise<VfsEntry>;
  mkdir(path: string, options?: VfsMkdirOptions): Promise<VfsEntry>;
  rename(ref: VfsRef, name: string): Promise<VfsEntry>;
  move(ref: VfsRef, to: string, options?: VfsMoveOptions): Promise<VfsEntry>;
  copy(ref: VfsRef, to: string, options?: VfsMoveOptions): Promise<VfsEntry>;
  remove(ref: VfsRef, options?: VfsRemoveOptions): Promise<void>;
  apply(ops: readonly VfsOp[]): Promise<VfsApplyResult>;
  snapshot(): Promise<VfsSnapshot>;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toBytes(input: Uint8Array | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new FileError("InvalidOperation", "", "Expected Uint8Array or ArrayBuffer.");
}

function normalizeReadBytes(raw: Uint8Array | ArrayBuffer): Uint8Array {
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
}

/** Reconstructs a typed `FileError` or plain `Error` from a host capability error payload. */
export function reconstructVfsError(
  data: { readonly code?: unknown; readonly path?: unknown; readonly error?: unknown },
  fallbackMessage = "Capability call failed.",
): Error {
  const message = typeof data.error === "string" ? data.error : fallbackMessage;
  if (isFileErrorReason(data.code)) {
    return new FileError(data.code, typeof data.path === "string" ? data.path : "", message);
  }
  return new Error(message);
}

/**
 * Transport-agnostic VFS client shared by `@scope/app` and `@scope/migration`.
 */
export function createVfsClient(call: VfsCallTransport): VfsCoreClient {
  const client: VfsCoreClient = {
    async stat(ref: VfsRef): Promise<VfsEntry> {
      return call<VfsEntry>("stat", { ref });
    },
    async list(ref: VfsRef = "/"): Promise<VfsEntry[]> {
      return call<VfsEntry[]>("list", { ref });
    },
    async walk(ref: VfsRef = "/"): Promise<VfsEntry[]> {
      return call<VfsEntry[]>("walk", { ref });
    },
    async readBytes(ref: VfsRef, limit?: number): Promise<Uint8Array> {
      const res = await call<VfsReadResult>("read", {
        ref,
        ...(limit !== undefined ? { limit } : {}),
      });
      return normalizeReadBytes(res.bytes);
    },
    async readText(ref: VfsRef, limit?: number): Promise<string> {
      const bytes = await client.readBytes(ref, limit);
      return textDecoder.decode(bytes);
    },
    async readRange(ref: VfsRef, start: number, length: number): Promise<VfsReadRangeResult> {
      const res = await call<VfsReadRangeResult>("readRange", { ref, start, length });
      return { ...res, bytes: normalizeReadBytes(res.bytes) };
    },
    async writeBytes(
      ref: VfsRef,
      bytes: Uint8Array | ArrayBuffer,
      options: VfsWriteOptions = {},
    ): Promise<VfsEntry> {
      const payload = toBytes(bytes);
      return call<VfsEntry>("write", {
        ref,
        bytes: payload,
        ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
        parents: Boolean(options.parents),
      });
    },
    async writeText(ref: VfsRef, text: string, options: VfsWriteOptions = {}): Promise<VfsEntry> {
      return client.writeBytes(ref, textEncoder.encode(String(text)), options);
    },
    async mkdir(path: string, options: VfsMkdirOptions = {}): Promise<VfsEntry> {
      return call<VfsEntry>("mkdir", { path, parents: Boolean(options.parents) });
    },
    async rename(ref: VfsRef, name: string): Promise<VfsEntry> {
      return call<VfsEntry>("rename", { ref, name });
    },
    async move(ref: VfsRef, to: string, options: VfsMoveOptions = {}): Promise<VfsEntry> {
      return call<VfsEntry>("move", {
        ref,
        to,
        overwrite: Boolean(options.overwrite),
        parents: Boolean(options.parents),
      });
    },
    async copy(ref: VfsRef, to: string, options: VfsMoveOptions = {}): Promise<VfsEntry> {
      return call<VfsEntry>("copy", {
        ref,
        to,
        overwrite: Boolean(options.overwrite),
        parents: Boolean(options.parents),
      });
    },
    async remove(ref: VfsRef, options: VfsRemoveOptions = {}): Promise<void> {
      await call("remove", {
        ref,
        recursive: Boolean(options.recursive),
        ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
      });
    },
    async apply(ops: readonly VfsOp[]): Promise<VfsApplyResult> {
      return call<VfsApplyResult>("apply", { ops });
    },
    async snapshot(): Promise<VfsSnapshot> {
      return call<VfsSnapshot>("snapshot", {});
    },
  };
  return client;
}
