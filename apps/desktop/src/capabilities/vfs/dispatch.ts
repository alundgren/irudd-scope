import { parseVfsRef } from "./helpers.ts";
import { FileError, MAX_VFS_BATCH_BYTES } from "./paths.ts";
import type {
  AppVfsBackend,
  VfsApplyResult,
  VfsAuthor,
  VfsDeletedEntry,
  VfsEntry,
  VfsOp,
  VfsReadRangeResult,
  VfsReadResult,
  VfsRef,
  VfsRevision,
  VfsSnapshot,
} from "./types.ts";

export const MAX_VFS_BATCH_OPS = 200;

export type VfsDispatchTarget = {
  stat: (ref: VfsRef) => VfsEntry | Promise<VfsEntry>;
  list: (ref?: VfsRef) => VfsEntry[] | Promise<VfsEntry[]>;
  walk: (ref?: VfsRef) => VfsEntry[] | Promise<VfsEntry[]>;
  read: (ref: VfsRef, limit?: number) => VfsReadResult | Promise<VfsReadResult>;
  readRange: (
    ref: VfsRef,
    start: number,
    length: number,
  ) => VfsReadRangeResult | Promise<VfsReadRangeResult>;
  history: (ref: VfsRef) => VfsRevision[] | Promise<VfsRevision[]>;
  snapshot: () => VfsSnapshot | Promise<VfsSnapshot>;
  recentDeletes?: () => VfsDeletedEntry[] | Promise<VfsDeletedEntry[]>;
  apply: (ops: readonly VfsOp[], author: VfsAuthor) => VfsApplyResult | Promise<VfsApplyResult>;
};

export type VfsDispatchOptions = {
  readonly author: VfsAuthor;
  readonly allowRestore?: boolean;
  readonly allowRecentDeletes?: boolean;
};

/** Binds a tab-scoped `AppVfsBackend` to a single tab for shared VFS method dispatch. */
export function bindVfsBackend(backend: AppVfsBackend, tabId: string): VfsDispatchTarget {
  return {
    stat: (ref) => backend.stat(tabId, ref),
    list: (ref) => backend.list(tabId, ref),
    walk: (ref) => backend.walk(tabId, ref),
    read: (ref, limit) => backend.read(tabId, ref, limit),
    readRange: (ref, start, length) => backend.readRange(tabId, ref, start, length),
    history: (ref) => backend.history(tabId, ref),
    snapshot: () => backend.snapshot(tabId),
    recentDeletes: () => backend.recentDeletes(tabId),
    apply: (ops, author) => backend.apply(tabId, ops, author),
  };
}

export function parseVfsBytes(value: unknown, path = ""): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new FileError("InvalidOperation", path, "Expected binary Uint8Array payload.");
}

export function parseOptionalIfVersion(value: unknown, path: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  throw new FileError(
    "InvalidOperation",
    path,
    "ifVersion must be null or a non-negative integer.",
  );
}

function refPathLabel(ref: VfsRef): string {
  return typeof ref === "string" ? ref : "path" in ref ? ref.path : `#${ref.id}`;
}

export function parseVfsOp(raw: unknown, options: { readonly allowRestore?: boolean } = {}): VfsOp {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FileError("InvalidOperation", "", "Each VFS operation must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.op) {
    case "mkdir":
      if (typeof obj.path !== "string") {
        throw new FileError("InvalidPath", "", "mkdir requires a path string.");
      }
      return { op: "mkdir", path: obj.path, parents: Boolean(obj.parents) };
    case "write": {
      const ref = parseVfsRef(obj.ref);
      const refLabel = refPathLabel(ref);
      const bytes = parseVfsBytes(obj.bytes, refLabel);
      const ifVersion = parseOptionalIfVersion(obj.ifVersion, refLabel);
      return {
        op: "write",
        ref,
        bytes,
        ...(ifVersion !== undefined ? { ifVersion } : {}),
        parents: Boolean(obj.parents),
      };
    }
    case "rename":
      if (typeof obj.name !== "string") {
        throw new FileError("InvalidPath", "", "rename requires a name string.");
      }
      return { op: "rename", ref: parseVfsRef(obj.ref), name: obj.name };
    case "move":
      if (typeof obj.to !== "string") {
        throw new FileError("InvalidPath", "", "move requires a destination path string.");
      }
      return {
        op: "move",
        ref: parseVfsRef(obj.ref),
        to: obj.to,
        overwrite: Boolean(obj.overwrite),
        parents: Boolean(obj.parents),
      };
    case "copy":
      if (typeof obj.to !== "string") {
        throw new FileError("InvalidPath", "", "copy requires a destination path string.");
      }
      return {
        op: "copy",
        ref: parseVfsRef(obj.ref),
        to: obj.to,
        overwrite: Boolean(obj.overwrite),
        parents: Boolean(obj.parents),
      };
    case "remove": {
      const ref = parseVfsRef(obj.ref);
      const refLabel = refPathLabel(ref);
      const ifVersion =
        obj.ifVersion === undefined
          ? undefined
          : typeof obj.ifVersion === "number" &&
              Number.isInteger(obj.ifVersion) &&
              obj.ifVersion >= 0
            ? obj.ifVersion
            : (() => {
                throw new FileError(
                  "InvalidOperation",
                  refLabel,
                  "ifVersion must be a non-negative integer.",
                );
              })();
      return {
        op: "remove",
        ref,
        recursive: Boolean(obj.recursive),
        ...(ifVersion !== undefined ? { ifVersion } : {}),
      };
    }
    case "restore":
      if (!options.allowRestore) {
        throw new FileError("InvalidOperation", "/", "Only a person can restore deleted files.");
      }
      if (typeof obj.id !== "number" || !Number.isInteger(obj.id) || obj.id < 1) {
        throw new FileError("InvalidOperation", "/", "restore requires a positive integer id.");
      }
      return { op: "restore", id: obj.id };
    default:
      throw new FileError("InvalidOperation", "", `Unknown VFS operation: ${String(obj.op)}.`);
  }
}

export function parseVfsBatchOps(
  rawOps: unknown,
  options: { readonly allowRestore?: boolean; readonly requireNonEmpty?: boolean } = {},
): VfsOp[] {
  if (!Array.isArray(rawOps) || rawOps.length > MAX_VFS_BATCH_OPS) {
    throw new FileError(
      "InvalidOperation",
      options.requireNonEmpty ? "/" : "",
      options.requireNonEmpty
        ? `apply requires between 1 and ${MAX_VFS_BATCH_OPS} operations.`
        : `apply requires an array of at most ${MAX_VFS_BATCH_OPS} operations.`,
    );
  }
  if (options.requireNonEmpty && rawOps.length === 0) {
    throw new FileError(
      "InvalidOperation",
      "/",
      `apply requires between 1 and ${MAX_VFS_BATCH_OPS} operations.`,
    );
  }
  const ops = rawOps.map((raw) => parseVfsOp(raw, { allowRestore: options.allowRestore }));
  let totalBytes = 0;
  for (const op of ops) {
    if (op.op === "write") {
      totalBytes += op.bytes.byteLength;
      if (totalBytes > MAX_VFS_BATCH_BYTES) {
        throw new FileError(
          "FileTooLarge",
          "/",
          `Batch payload (${totalBytes} bytes) exceeds max batch size of ${MAX_VFS_BATCH_BYTES} bytes.`,
        );
      }
    }
  }
  return ops;
}

export function summarizeVfsOpsForLog(ops: readonly VfsOp[]): { method: string; args: unknown } {
  if (ops.length === 1) {
    const single = ops[0]!;
    if (single.op === "write") {
      return {
        method: "write",
        args: {
          ref: single.ref,
          byteLength: single.bytes.byteLength,
          ...(single.ifVersion !== undefined ? { ifVersion: single.ifVersion } : {}),
          ...(single.parents ? { parents: true } : {}),
        },
      };
    }
    const { op, ...rest } = single;
    return { method: op, args: rest };
  }
  return {
    method: "apply",
    args: {
      opCount: ops.length,
      ops: ops.slice(0, 10).map((item) => item.op),
    },
  };
}

export function summarizeVfsArgsForLog(method: string, args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const obj = args as Record<string, unknown>;
  if (method === "write") {
    const bytes = obj.bytes;
    const byteLength = ArrayBuffer.isView(bytes)
      ? bytes.byteLength
      : bytes instanceof ArrayBuffer
        ? bytes.byteLength
        : 0;
    return {
      ref: obj.ref,
      byteLength,
      ...(obj.ifVersion !== undefined ? { ifVersion: obj.ifVersion } : {}),
      ...(obj.parents ? { parents: true } : {}),
    };
  }
  if (method === "apply" && Array.isArray(obj.ops)) {
    return {
      opCount: obj.ops.length,
      ops: obj.ops.slice(0, 10).map((entry) => {
        if (!entry || typeof entry !== "object") return "invalid";
        const item = entry as Record<string, unknown>;
        return item.op;
      }),
    };
  }
  return args;
}

/**
 * Single validated VFS method parser and dispatcher shared by the desktop main service,
 * migration sandbox runner, smoke-boot runner, and preview SDK.
 */
export async function dispatchVfsMethod(
  target: VfsDispatchTarget,
  method: string,
  rawArgs: unknown,
  options: VfsDispatchOptions,
): Promise<unknown> {
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  const allowRestore = Boolean(options.allowRestore);

  switch (method) {
    case "stat":
      return await target.stat(parseVfsRef(args.ref));
    case "list":
      return await target.list(args.ref === undefined ? "/" : parseVfsRef(args.ref));
    case "walk":
      return await target.walk(args.ref === undefined ? "/" : parseVfsRef(args.ref));
    case "read": {
      const limit =
        args.limit === undefined
          ? undefined
          : typeof args.limit === "number"
            ? args.limit
            : (() => {
                throw new FileError("InvalidOperation", "", "limit must be a number.");
              })();
      return await target.read(parseVfsRef(args.ref), limit);
    }
    case "readRange": {
      if (typeof args.start !== "number" || typeof args.length !== "number") {
        throw new FileError("InvalidOperation", "", "readRange requires numeric start and length.");
      }
      return await target.readRange(parseVfsRef(args.ref), args.start, args.length);
    }
    case "history":
      return await target.history(parseVfsRef(args.ref));
    case "snapshot":
      return await target.snapshot();
    case "recentDeletes": {
      if (!options.allowRecentDeletes || !target.recentDeletes) {
        throw new FileError("InvalidOperation", "/", `Unknown VFS method: ${method}`);
      }
      return await target.recentDeletes();
    }
    case "mkdir": {
      const op = parseVfsOp(
        { op: "mkdir", path: args.path, parents: args.parents },
        { allowRestore },
      );
      const applied = await target.apply([op], options.author);
      return applied.results[0];
    }
    case "write": {
      const op = parseVfsOp(
        {
          op: "write",
          ref: args.ref,
          bytes: args.bytes,
          ifVersion: args.ifVersion,
          parents: args.parents,
        },
        { allowRestore },
      );
      const applied = await target.apply([op], options.author);
      return applied.results[0];
    }
    case "rename": {
      const op = parseVfsOp({ op: "rename", ref: args.ref, name: args.name }, { allowRestore });
      const applied = await target.apply([op], options.author);
      return applied.results[0];
    }
    case "move": {
      const op = parseVfsOp(
        {
          op: "move",
          ref: args.ref,
          to: args.to,
          overwrite: args.overwrite,
          parents: args.parents,
        },
        { allowRestore },
      );
      const applied = await target.apply([op], options.author);
      return applied.results[0];
    }
    case "copy": {
      const op = parseVfsOp(
        {
          op: "copy",
          ref: args.ref,
          to: args.to,
          overwrite: args.overwrite,
          parents: args.parents,
        },
        { allowRestore },
      );
      const applied = await target.apply([op], options.author);
      return applied.results[0];
    }
    case "remove": {
      const op = parseVfsOp(
        {
          op: "remove",
          ref: args.ref,
          recursive: args.recursive,
          ifVersion: args.ifVersion,
        },
        { allowRestore },
      );
      await target.apply([op], options.author);
      return null;
    }
    case "restore": {
      const op = parseVfsOp({ op: "restore", id: args.id }, { allowRestore });
      const applied = await target.apply([op], options.author);
      return applied.results[0] ?? null;
    }
    case "apply": {
      const ops = parseVfsBatchOps(args.ops, { allowRestore });
      return await target.apply(ops, options.author);
    }
    default:
      throw new FileError("InvalidOperation", "/", `Unknown VFS method: ${method}`);
  }
}
