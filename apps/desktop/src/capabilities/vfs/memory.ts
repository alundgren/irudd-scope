import {
  FileError,
  MAX_APP_BYTES,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  RECENT_DELETES,
  formatPath,
  parsePath,
  validateSegment,
} from "./paths.ts";
import {
  compareVfsEntries,
  rootVfsEntry,
  type VfsAction,
  type VfsApplyResult,
  type VfsAuthor,
  type VfsChange,
  type VfsChangeEvent,
  type VfsDeletedEntry,
  type VfsEntry,
  type VfsLimits,
  type VfsOp,
  type VfsReadRangeResult,
  type VfsReadResult,
  type VfsRef,
  type VfsRevision,
  type VfsSeedRecord,
  type VfsSnapshot,
} from "./types.ts";

type MemEntry = {
  id: number;
  parent: number | null;
  name: string;
  folder: boolean;
  contentId: number | null;
  size: number;
  version: number;
  modified: number;
  deleted: number | null;
};

type MemContent = {
  id: number;
  bytes: Uint8Array;
};

type MemRevision = {
  id: number;
  entryId: number;
  author: string;
  action: VfsAction;
  path: string;
  fromPath: string | null;
  contentId: number | null;
  replacedId: number | null;
  createdAt: number;
};

type MemState = {
  entries: Map<number, MemEntry>;
  contents: Map<number, MemContent>;
  revisions: MemRevision[];
  nextEntryId: number;
  nextContentId: number;
  nextRevisionId: number;
  seq: number;
};

const DEFAULT_LIMITS: VfsLimits = {
  maxFileBytes: MAX_FILE_BYTES,
  maxAppBytes: MAX_APP_BYTES,
  keepRecentDeletes: RECENT_DELETES,
  maxEntries: MAX_ENTRIES,
};

function cloneState(source: MemState): MemState {
  const entries = new Map<number, MemEntry>();
  for (const [id, entry] of source.entries) entries.set(id, { ...entry });
  const contents = new Map<number, MemContent>();
  // Content payloads are immutable once written, so sharing the Uint8Array reference is safe.
  for (const [id, content] of source.contents) contents.set(id, content);
  return {
    entries,
    contents,
    revisions: source.revisions.map((rev) => ({ ...rev })),
    nextEntryId: source.nextEntryId,
    nextContentId: source.nextContentId,
    nextRevisionId: source.nextRevisionId,
    seq: source.seq,
  };
}

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export type MemoryVfsSerializedEntry = {
  readonly path: string;
  readonly folder: boolean;
  readonly bytes?: Uint8Array;
  readonly version: number;
  readonly modified: number;
};

/**
 * Ephemeral in-memory VFS matching the SQLite VFS API and semantics.
 * Used by `@scope/app` in Canvas preview and offscreen inspection runs so
 * scripts can test VFS behavior without touching main or `scope.db`.
 */
export class MemoryVfs {
  private state: MemState = {
    entries: new Map(),
    contents: new Map(),
    revisions: [],
    nextEntryId: 1,
    nextContentId: 1,
    nextRevisionId: 1,
    seq: 0,
  };
  private readonly limits: VfsLimits;
  private readonly changeListeners = new Set<(event: VfsChangeEvent) => void>();
  private readonly deleteListeners = new Set<() => void>();

  constructor(limits: Partial<VfsLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  seed(seedData: unknown): void {
    if (!seedData || typeof seedData !== "object") return;
    const encoder = new TextEncoder();
    const ops: VfsOp[] = [];
    if (Array.isArray(seedData)) {
      for (const item of seedData) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        if (typeof record.path !== "string") continue;
        if (record.folder === true) {
          ops.push({ op: "mkdir", path: record.path, parents: true });
        } else if (typeof record.base64 === "string") {
          ops.push({
            op: "write",
            ref: record.path,
            bytes: decodeBase64(record.base64),
            parents: true,
          });
        } else if (typeof record.text === "string" || typeof record.content === "string") {
          const text = typeof record.text === "string" ? record.text : (record.content as string);
          ops.push({ op: "write", ref: record.path, bytes: encoder.encode(text), parents: true });
        }
      }
    } else {
      for (const [path, value] of Object.entries(seedData as VfsSeedRecord)) {
        if (typeof value === "string") {
          ops.push({ op: "write", ref: path, bytes: encoder.encode(value), parents: true });
        } else if (value && typeof value === "object") {
          if ("folder" in value && value.folder === true) {
            ops.push({ op: "mkdir", path, parents: true });
          } else if ("base64" in value && typeof value.base64 === "string") {
            ops.push({
              op: "write",
              ref: path,
              bytes: decodeBase64(value.base64),
              parents: true,
            });
          } else if ("text" in value && typeof value.text === "string") {
            ops.push({ op: "write", ref: path, bytes: encoder.encode(value.text), parents: true });
          }
        }
      }
    }
    if (ops.length > 0) {
      this.applySync(ops, "person", false);
    }
  }

  /** Replaces in-memory contents with a lossless snapshot of live folders and files. */
  loadEntries(entries: readonly MemoryVfsSerializedEntry[]): void {
    const sorted = [...entries].sort((a, b) => {
      const aDepth = parsePath(a.path).length;
      const bDepth = parsePath(b.path).length;
      if (aDepth !== bDepth) return aDepth - bDepth;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    const next: MemState = {
      entries: new Map(),
      contents: new Map(),
      revisions: [],
      nextEntryId: 1,
      nextContentId: 1,
      nextRevisionId: 1,
      seq: 0,
    };
    const idByPath = new Map<string, number>();
    for (const item of sorted) {
      const segments = parsePath(item.path);
      if (segments.length === 0) continue;
      let parentId: number | null = null;
      for (let i = 0; i < segments.length - 1; i++) {
        const prefix = formatPath(segments.slice(0, i + 1));
        let existingId = idByPath.get(prefix);
        if (existingId === undefined) {
          existingId = next.nextEntryId++;
          next.entries.set(existingId, {
            id: existingId,
            parent: parentId,
            name: segments[i]!,
            folder: true,
            contentId: null,
            size: 0,
            version: 0,
            modified: item.modified,
            deleted: null,
          });
          idByPath.set(prefix, existingId);
        }
        parentId = existingId;
      }
      const fullPath = formatPath(segments);
      const name = segments.at(-1)!;
      if (item.folder) {
        if (!idByPath.has(fullPath)) {
          const id = next.nextEntryId++;
          next.entries.set(id, {
            id,
            parent: parentId,
            name,
            folder: true,
            contentId: null,
            size: 0,
            version: 0,
            modified: item.modified,
            deleted: null,
          });
          idByPath.set(fullPath, id);
        }
        continue;
      }
      const bytes = item.bytes ? new Uint8Array(item.bytes) : new Uint8Array(0);
      const contentId = next.nextContentId++;
      next.contents.set(contentId, { id: contentId, bytes });
      const id = next.nextEntryId++;
      next.entries.set(id, {
        id,
        parent: parentId,
        name,
        folder: false,
        contentId,
        size: bytes.byteLength,
        version: Math.max(1, item.version),
        modified: item.modified,
        deleted: null,
      });
      idByPath.set(fullPath, id);
    }
    this.state = next;
  }

  /** Exports every live folder and file with its bytes, version, and modified timestamp. */
  exportEntries(): MemoryVfsSerializedEntry[] {
    const out: MemoryVfsSerializedEntry[] = [];
    for (const entry of this.walk("/")) {
      if (entry.folder) {
        out.push({
          path: entry.path,
          folder: true,
          version: entry.version,
          modified: entry.modified,
        });
      } else {
        const raw = this.state.entries.get(entry.id);
        const content = raw?.contentId ? this.state.contents.get(raw.contentId) : undefined;
        out.push({
          path: entry.path,
          folder: false,
          bytes: content ? new Uint8Array(content.bytes) : new Uint8Array(0),
          version: entry.version,
          modified: entry.modified,
        });
      }
    }
    return out;
  }

  /** Creates an isolated copy sharing immutable file payload references. */
  clone(): MemoryVfs {
    const copy = new MemoryVfs(this.limits);
    copy.state = cloneState(this.state);
    return copy;
  }

  stat(ref: VfsRef): VfsEntry {
    return this.resolveLive(this.state, ref);
  }

  list(ref: VfsRef = "/"): VfsEntry[] {
    const folder = this.resolveLive(this.state, ref);
    if (!folder.folder) {
      throw new FileError("NotADirectory", folder.path, `Not a directory: "${folder.path}".`);
    }
    return this.childrenOf(this.state, folder.id === 0 ? null : folder.id).map((entry) =>
      this.toPublicEntry(this.state, entry),
    );
  }

  walk(ref: VfsRef = "/"): VfsEntry[] {
    const folder = this.resolveLive(this.state, ref);
    if (!folder.folder) {
      throw new FileError("NotADirectory", folder.path, `Not a directory: "${folder.path}".`);
    }
    const result: VfsEntry[] = [];
    const visit = (parentId: number | null) => {
      for (const child of this.childrenOf(this.state, parentId)) {
        result.push(this.toPublicEntry(this.state, child));
        if (child.folder) visit(child.id);
      }
    };
    visit(folder.id === 0 ? null : folder.id);
    return result;
  }

  read(ref: VfsRef, limit?: number): VfsReadResult {
    const entry = this.resolveLive(this.state, ref);
    if (entry.folder) {
      throw new FileError("IsADirectory", entry.path, `Cannot read directory: "${entry.path}".`);
    }
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 0) {
        throw new FileError(
          "InvalidOperation",
          entry.path,
          "Read limit must be a non-negative integer.",
        );
      }
      if (entry.size > limit) {
        throw new FileError(
          "FileTooLarge",
          entry.path,
          `File "${entry.path}" (${entry.size} bytes) exceeds read limit of ${limit} bytes.`,
        );
      }
    }
    const raw = this.state.entries.get(entry.id);
    const content = raw?.contentId ? this.state.contents.get(raw.contentId) : undefined;
    const bytes = content ? new Uint8Array(content.bytes) : new Uint8Array(0);
    return { entry, bytes };
  }

  readRange(ref: VfsRef, start: number, length: number): VfsReadRangeResult {
    const entry = this.resolveLive(this.state, ref);
    if (entry.folder) {
      throw new FileError("IsADirectory", entry.path, `Cannot read directory: "${entry.path}".`);
    }
    if (!Number.isInteger(start) || start < 0 || !Number.isInteger(length) || length < 0) {
      throw new FileError(
        "InvalidOperation",
        entry.path,
        "Range start and length must be non-negative integers.",
      );
    }
    if (start >= entry.size || length === 0) {
      return { entry, start, bytes: new Uint8Array(0), totalSize: entry.size };
    }
    const raw = this.state.entries.get(entry.id);
    const content = raw?.contentId ? this.state.contents.get(raw.contentId) : undefined;
    const end = Math.min(entry.size, start + length);
    const slice = content ? content.bytes.slice(start, end) : new Uint8Array(0);
    return { entry, start, bytes: slice, totalSize: entry.size };
  }

  history(ref: VfsRef): VfsRevision[] {
    let entryId: number;
    if (typeof ref === "object" && ref !== null && "id" in ref) {
      if (ref.id === 0) {
        throw new FileError("InvalidOperation", "/", "Root directory has no revision history.");
      }
      const existing = this.state.entries.get(ref.id);
      const hasRev = this.state.revisions.some((rev) => rev.entryId === ref.id);
      if (!existing && !hasRev) {
        throw new FileError("NotFound", `#${ref.id}`, `Entry #${ref.id} was not found.`);
      }
      entryId = ref.id;
    } else {
      const entry = this.resolveLive(this.state, ref);
      if (entry.id === 0) {
        throw new FileError("InvalidOperation", "/", "Root directory has no revision history.");
      }
      entryId = entry.id;
    }
    return this.state.revisions
      .filter((rev) => rev.entryId === entryId)
      .sort((a, b) => a.id - b.id)
      .map((rev) => ({ ...rev }));
  }

  snapshot(): VfsSnapshot {
    return { seq: this.state.seq, entries: this.walk("/") };
  }

  recentDeletes(): VfsDeletedEntry[] {
    const groups = new Map<number, MemEntry[]>();
    for (const entry of this.state.entries.values()) {
      if (entry.deleted === null) continue;
      let list = groups.get(entry.deleted);
      if (!list) {
        list = [];
        groups.set(entry.deleted, list);
      }
      list.push(entry);
    }
    const results: VfsDeletedEntry[] = [];
    for (const [delRevId, entries] of groups) {
      const rev = this.state.revisions.find((r) => r.id === delRevId && r.action === "delete");
      const rootEntry = rev ? entries.find((e) => e.id === rev.entryId) : entries[0];
      if (!rootEntry) continue;
      results.push({
        id: rootEntry.id,
        deleteRevisionId: delRevId,
        path: rev?.path ?? `/${rootEntry.name}`,
        name: rootEntry.name,
        folder: rootEntry.folder,
        size: rootEntry.size,
        deletedAt: rev?.createdAt ?? rootEntry.modified,
        author: rev?.author ?? "app",
        itemCount: entries.length,
      });
    }
    return results.sort((a, b) => b.deleteRevisionId - a.deleteRevisionId);
  }

  apply(ops: readonly VfsOp[], author: VfsAuthor = "app"): VfsApplyResult {
    return this.applySync(ops, author, true);
  }

  watch(listener: (event: VfsChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  watchDeleted(listener: () => void): () => void {
    this.deleteListeners.add(listener);
    return () => {
      this.deleteListeners.delete(listener);
    };
  }

  private applySync(ops: readonly VfsOp[], author: VfsAuthor, notify: boolean): VfsApplyResult {
    const work = cloneState(this.state);
    const changes: VfsChangeEvent[] = [];
    const results: (VfsEntry | null)[] = [];
    let deletesChanged = false;
    const now = Date.now();
    let liveEntryCount = 0;
    for (const entry of work.entries.values()) {
      if (entry.deleted === null) liveEntryCount += 1;
    }

    const reserveLiveEntries = (count: number, path: string) => {
      if (liveEntryCount + count > this.limits.maxEntries) {
        throw new FileError(
          "FileTooLarge",
          path,
          `App entry limit (${this.limits.maxEntries} entries) would be exceeded by "${path}".`,
        );
      }
      liveEntryCount += count;
    };

    const clearEntryRevisionContentLinks = (entryId: number) => {
      for (const rev of work.revisions) {
        if (rev.entryId === entryId) {
          rev.contentId = null;
          rev.replacedId = null;
        }
      }
    };

    const gcUnreferencedContents = () => {
      this.gcContents(work);
    };

    const emit = (change: VfsChange) => {
      work.seq += 1;
      changes.push({ seq: work.seq, change });
    };

    const addRevision = (input: Omit<MemRevision, "id" | "createdAt">): number => {
      const id = work.nextRevisionId++;
      work.revisions.push({ id, ...input, createdAt: now });
      return id;
    };

    const totalBytes = () => {
      let sum = 0;
      for (const content of work.contents.values()) sum += content.bytes.byteLength;
      return sum;
    };

    const storeContent = (
      bytes: Uint8Array,
      path: string,
      replacedContentId: number | null = null,
    ): number => {
      if (bytes.byteLength > this.limits.maxFileBytes) {
        throw new FileError(
          "FileTooLarge",
          path,
          `File "${path}" (${bytes.byteLength} bytes) exceeds max file size of ${this.limits.maxFileBytes} bytes.`,
        );
      }
      let reclaimable = 0;
      if (replacedContentId !== null) {
        let refCount = 0;
        for (const entry of work.entries.values()) {
          if (entry.contentId === replacedContentId) refCount += 1;
        }
        if (refCount <= 1) {
          reclaimable = work.contents.get(replacedContentId)?.bytes.byteLength ?? 0;
        }
      }
      if (totalBytes() - reclaimable + bytes.byteLength > this.limits.maxAppBytes) {
        throw new FileError(
          "FileTooLarge",
          path,
          `App storage limit (${this.limits.maxAppBytes} bytes) would be exceeded by "${path}".`,
        );
      }
      const id = work.nextContentId++;
      work.contents.set(id, { id, bytes: new Uint8Array(bytes) });
      return id;
    };

    const ensureFolderPath = (segments: readonly string[], parents: boolean): number | null => {
      let parentId: number | null = null;
      for (let i = 0; i < segments.length; i++) {
        const name = segments[i]!;
        const currentPath = formatPath(segments.slice(0, i + 1));
        const found = this.findLiveChild(work, parentId, name);
        if (found) {
          if (!found.folder) {
            throw new FileError(
              "NotADirectory",
              currentPath,
              `Parent path is a file, not a directory: "${currentPath}".`,
            );
          }
          parentId = found.id;
          continue;
        }
        if (!parents) {
          throw new FileError(
            "NotFound",
            currentPath,
            `Parent directory does not exist: "${currentPath}".`,
          );
        }
        reserveLiveEntries(1, currentPath);
        const entry: MemEntry = {
          id: work.nextEntryId++,
          parent: parentId,
          name,
          folder: true,
          contentId: null,
          size: 0,
          version: 0,
          modified: now,
          deleted: null,
        };
        work.entries.set(entry.id, entry);
        addRevision({
          entryId: entry.id,
          author,
          action: "create",
          path: currentPath,
          fromPath: null,
          contentId: null,
          replacedId: null,
        });
        emit({ kind: "created", entry: this.toPublicEntry(work, entry) });
        parentId = entry.id;
      }
      return parentId;
    };

    for (const op of ops) {
      switch (op.op) {
        case "mkdir": {
          const segments = parsePath(op.path);
          if (segments.length === 0) {
            if (op.parents) {
              results.push(rootVfsEntry());
              break;
            }
            throw new FileError("AlreadyExists", "/", "Root directory already exists.");
          }
          const parentId = ensureFolderPath(segments.slice(0, -1), Boolean(op.parents));
          const name = segments.at(-1)!;
          const targetPath = formatPath(segments);
          const existing = this.findLiveChild(work, parentId, name);
          if (existing) {
            if (op.parents && existing.folder) {
              results.push(this.toPublicEntry(work, existing));
              break;
            }
            throw new FileError(
              "AlreadyExists",
              targetPath,
              `Path already exists: "${targetPath}".`,
            );
          }
          reserveLiveEntries(1, targetPath);
          const created: MemEntry = {
            id: work.nextEntryId++,
            parent: parentId,
            name,
            folder: true,
            contentId: null,
            size: 0,
            version: 0,
            modified: now,
            deleted: null,
          };
          work.entries.set(created.id, created);
          addRevision({
            entryId: created.id,
            author,
            action: "create",
            path: targetPath,
            fromPath: null,
            contentId: null,
            replacedId: null,
          });
          const pub = this.toPublicEntry(work, created);
          emit({ kind: "created", entry: pub });
          results.push(pub);
          break;
        }
        case "write": {
          const bytes =
            op.bytes instanceof Uint8Array ? op.bytes : new Uint8Array(op.bytes as ArrayBuffer);
          if (typeof op.ref === "object" && op.ref !== null && "id" in op.ref) {
            const existing = this.resolveLiveRaw(work, op.ref);
            if (!existing) {
              throw new FileError("IsADirectory", "/", "Cannot write to root directory.");
            }
            const targetPath = this.pathOf(work, existing);
            if (existing.folder) {
              throw new FileError(
                "IsADirectory",
                targetPath,
                `Cannot write to directory: "${targetPath}".`,
              );
            }
            if (op.ifVersion === null) {
              throw new FileError(
                "VersionConflict",
                targetPath,
                `File already exists at "${targetPath}".`,
              );
            }
            if (typeof op.ifVersion === "number" && existing.version !== op.ifVersion) {
              throw new FileError(
                "VersionConflict",
                targetPath,
                `Version conflict for "${targetPath}": expected ${op.ifVersion}, found ${existing.version}.`,
              );
            }
            const contentId = storeContent(bytes, targetPath, existing.contentId);
            const replacedId = existing.contentId;
            existing.contentId = contentId;
            existing.size = bytes.byteLength;
            existing.version += 1;
            existing.modified = now;
            clearEntryRevisionContentLinks(existing.id);
            addRevision({
              entryId: existing.id,
              author,
              action: "write",
              path: targetPath,
              fromPath: null,
              contentId,
              replacedId,
            });
            gcUnreferencedContents();
            const pub = this.toPublicEntry(work, existing);
            emit({ kind: "written", entry: pub });
            results.push(pub);
            break;
          }

          const rawPath = typeof op.ref === "string" ? op.ref : op.ref.path;
          const segments = parsePath(rawPath);
          if (segments.length === 0) {
            throw new FileError("IsADirectory", "/", "Cannot write to root directory.");
          }
          const targetPath = formatPath(segments);
          const parentId = ensureFolderPath(segments.slice(0, -1), Boolean(op.parents));
          const name = segments.at(-1)!;
          const existing = this.findLiveChild(work, parentId, name);
          if (existing) {
            if (existing.folder) {
              throw new FileError(
                "IsADirectory",
                targetPath,
                `Cannot write to directory: "${targetPath}".`,
              );
            }
            if (op.ifVersion === null) {
              throw new FileError(
                "VersionConflict",
                targetPath,
                `File already exists at "${targetPath}".`,
              );
            }
            if (typeof op.ifVersion === "number" && existing.version !== op.ifVersion) {
              throw new FileError(
                "VersionConflict",
                targetPath,
                `Version conflict for "${targetPath}": expected ${op.ifVersion}, found ${existing.version}.`,
              );
            }
            const contentId = storeContent(bytes, targetPath, existing.contentId);
            const replacedId = existing.contentId;
            existing.contentId = contentId;
            existing.size = bytes.byteLength;
            existing.version += 1;
            existing.modified = now;
            clearEntryRevisionContentLinks(existing.id);
            addRevision({
              entryId: existing.id,
              author,
              action: "write",
              path: targetPath,
              fromPath: null,
              contentId,
              replacedId,
            });
            gcUnreferencedContents();
            const pub = this.toPublicEntry(work, existing);
            emit({ kind: "written", entry: pub });
            results.push(pub);
          } else {
            if (typeof op.ifVersion === "number") {
              throw new FileError(
                "VersionConflict",
                targetPath,
                `Version conflict for "${targetPath}": expected ${op.ifVersion}, but file does not exist.`,
              );
            }
            reserveLiveEntries(1, targetPath);
            const contentId = storeContent(bytes, targetPath);
            const created: MemEntry = {
              id: work.nextEntryId++,
              parent: parentId,
              name,
              folder: false,
              contentId,
              size: bytes.byteLength,
              version: 1,
              modified: now,
              deleted: null,
            };
            work.entries.set(created.id, created);
            addRevision({
              entryId: created.id,
              author,
              action: "create",
              path: targetPath,
              fromPath: null,
              contentId,
              replacedId: null,
            });
            const pub = this.toPublicEntry(work, created);
            emit({ kind: "created", entry: pub });
            results.push(pub);
          }
          break;
        }
        case "rename": {
          const entry = this.resolveLiveRaw(work, op.ref);
          if (!entry) {
            throw new FileError("InvalidOperation", "/", "Cannot rename root directory.");
          }
          const nextName = validateSegment(op.name, op.name);
          const fromPath = this.pathOf(work, entry);
          if (entry.name === nextName) {
            results.push(this.toPublicEntry(work, entry));
            break;
          }
          const clash = this.findLiveChild(work, entry.parent, nextName);
          const toPath = formatPath([...parsePath(fromPath).slice(0, -1), nextName]);
          if (clash) {
            throw new FileError("AlreadyExists", toPath, `Path already exists: "${toPath}".`);
          }
          entry.name = nextName;
          entry.modified = now;
          addRevision({
            entryId: entry.id,
            author,
            action: "rename",
            path: toPath,
            fromPath,
            contentId: entry.contentId,
            replacedId: null,
          });
          const pub = this.toPublicEntry(work, entry);
          emit({ kind: "moved", entry: pub, fromPath });
          results.push(pub);
          break;
        }
        case "move": {
          const entry = this.resolveLiveRaw(work, op.ref);
          if (!entry) {
            throw new FileError("InvalidOperation", "/", "Cannot move root directory.");
          }
          const fromPath = this.pathOf(work, entry);
          const toSegments = parsePath(op.to);
          if (toSegments.length === 0) {
            throw new FileError("InvalidOperation", "/", "Cannot move onto root directory.");
          }
          const toPath = formatPath(toSegments);
          if (fromPath === toPath) {
            results.push(this.toPublicEntry(work, entry));
            break;
          }
          if (entry.folder && toPath.startsWith(`${fromPath}/`)) {
            throw new FileError(
              "InvalidOperation",
              toPath,
              `Cannot move folder "${fromPath}" into itself ("${toPath}").`,
            );
          }
          const destParent = ensureFolderPath(toSegments.slice(0, -1), Boolean(op.parents));
          const destName = toSegments.at(-1)!;
          const existing = this.findLiveChild(work, destParent, destName);
          if (existing) {
            if (!op.overwrite) {
              throw new FileError("AlreadyExists", toPath, `Path already exists: "${toPath}".`);
            }
            if (existing.folder) {
              throw new FileError(
                "IsADirectory",
                toPath,
                `Cannot overwrite directory: "${toPath}".`,
              );
            }
            if (entry.folder) {
              throw new FileError(
                "NotADirectory",
                toPath,
                `Cannot overwrite file "${toPath}" with directory "${fromPath}".`,
              );
            }
            const replacedId = existing.contentId;
            work.entries.delete(existing.id);
            liveEntryCount -= 1;
            clearEntryRevisionContentLinks(existing.id);
            emit({ kind: "deleted", id: existing.id, path: toPath, folder: false });
            entry.parent = destParent;
            entry.name = destName;
            entry.modified = now;
            addRevision({
              entryId: entry.id,
              author,
              action: "replace",
              path: toPath,
              fromPath,
              contentId: entry.contentId,
              replacedId,
            });
            gcUnreferencedContents();
            const pub = this.toPublicEntry(work, entry);
            emit({ kind: "moved", entry: pub, fromPath });
            results.push(pub);
          } else {
            entry.parent = destParent;
            entry.name = destName;
            entry.modified = now;
            addRevision({
              entryId: entry.id,
              author,
              action: "move",
              path: toPath,
              fromPath,
              contentId: entry.contentId,
              replacedId: null,
            });
            const pub = this.toPublicEntry(work, entry);
            emit({ kind: "moved", entry: pub, fromPath });
            results.push(pub);
          }
          break;
        }
        case "copy": {
          const source = this.resolveLiveRaw(work, op.ref);
          if (!source) {
            throw new FileError("InvalidOperation", "/", "Cannot copy root directory.");
          }
          const fromPath = this.pathOf(work, source);
          const toSegments = parsePath(op.to);
          if (toSegments.length === 0) {
            throw new FileError("InvalidOperation", "/", "Cannot copy onto root directory.");
          }
          const toPath = formatPath(toSegments);
          if (source.folder && (toPath === fromPath || toPath.startsWith(`${fromPath}/`))) {
            throw new FileError(
              "InvalidOperation",
              toPath,
              `Cannot copy folder "${fromPath}" into itself ("${toPath}").`,
            );
          }
          const destParent = ensureFolderPath(toSegments.slice(0, -1), Boolean(op.parents));
          const destName = toSegments.at(-1)!;
          const existing = this.findLiveChild(work, destParent, destName);
          if (existing) {
            if (!op.overwrite) {
              throw new FileError("AlreadyExists", toPath, `Path already exists: "${toPath}".`);
            }
            if (existing.folder) {
              throw new FileError(
                "IsADirectory",
                toPath,
                `Cannot overwrite directory: "${toPath}".`,
              );
            }
            if (source.folder) {
              throw new FileError(
                "NotADirectory",
                toPath,
                `Cannot overwrite file "${toPath}" with directory "${fromPath}".`,
              );
            }
            const replacedId = existing.contentId;
            existing.contentId = source.contentId;
            existing.size = source.size;
            existing.version += 1;
            existing.modified = now;
            clearEntryRevisionContentLinks(existing.id);
            addRevision({
              entryId: existing.id,
              author,
              action: "replace",
              path: toPath,
              fromPath,
              contentId: source.contentId,
              replacedId,
            });
            gcUnreferencedContents();
            const pub = this.toPublicEntry(work, existing);
            emit({ kind: "written", entry: pub });
            results.push(pub);
          } else {
            const copyNode = (
              src: MemEntry,
              targetParent: number | null,
              targetName: string,
              srcPath: string,
              dstPath: string,
            ): MemEntry => {
              reserveLiveEntries(1, dstPath);
              const created: MemEntry = {
                id: work.nextEntryId++,
                parent: targetParent,
                name: targetName,
                folder: src.folder,
                contentId: src.contentId,
                size: src.size,
                version: src.folder ? 0 : 1,
                modified: now,
                deleted: null,
              };
              work.entries.set(created.id, created);
              addRevision({
                entryId: created.id,
                author,
                action: "copy",
                path: dstPath,
                fromPath: srcPath,
                contentId: src.contentId,
                replacedId: null,
              });
              emit({ kind: "created", entry: this.toPublicEntry(work, created) });
              if (src.folder) {
                for (const child of this.childrenOf(work, src.id)) {
                  copyNode(
                    child,
                    created.id,
                    child.name,
                    `${srcPath}/${child.name}`,
                    `${dstPath}/${child.name}`,
                  );
                }
              }
              return created;
            };
            const copied = copyNode(source, destParent, destName, fromPath, toPath);
            results.push(this.toPublicEntry(work, copied));
          }
          break;
        }
        case "remove": {
          const target = this.resolveLiveRaw(work, op.ref);
          if (!target) {
            throw new FileError("InvalidOperation", "/", "Cannot remove root directory.");
          }
          const targetPath = this.pathOf(work, target);
          if (op.ifVersion !== undefined && target.version !== op.ifVersion) {
            throw new FileError(
              "VersionConflict",
              targetPath,
              `Version conflict for "${targetPath}": expected ${op.ifVersion}, found ${target.version}.`,
            );
          }
          const descendants: { entry: MemEntry; path: string }[] = [];
          const collect = (parentId: number, parentPath: string) => {
            for (const child of this.childrenOf(work, parentId)) {
              const childPath = `${parentPath}/${child.name}`;
              if (child.folder) collect(child.id, childPath);
              descendants.push({ entry: child, path: childPath });
            }
          };
          if (target.folder) {
            collect(target.id, targetPath);
            if (descendants.length > 0 && !op.recursive) {
              throw new FileError(
                "DirectoryNotEmpty",
                targetPath,
                `Directory is not empty: "${targetPath}". Pass recursive: true to remove it.`,
              );
            }
          }
          const delRevId = addRevision({
            entryId: target.id,
            author,
            action: "delete",
            path: targetPath,
            fromPath: null,
            contentId: target.contentId,
            replacedId: null,
          });
          for (const item of descendants) {
            item.entry.deleted = delRevId;
            emit({
              kind: "deleted",
              id: item.entry.id,
              path: item.path,
              folder: item.entry.folder,
            });
          }
          target.deleted = delRevId;
          liveEntryCount -= descendants.length + 1;
          emit({ kind: "deleted", id: target.id, path: targetPath, folder: target.folder });
          this.pruneDeletes(work);
          deletesChanged = true;
          results.push(null);
          break;
        }
        case "restore": {
          if (author !== "person") {
            throw new FileError(
              "InvalidOperation",
              "/",
              "Only a person can restore deleted files.",
            );
          }
          const target = work.entries.get(op.id);
          if (!target || target.deleted === null) {
            throw new FileError("NotFound", `#${op.id}`, `Deleted entry #${op.id} was not found.`);
          }
          const delRevId = target.deleted;
          if (target.parent !== null) {
            const parent = work.entries.get(target.parent);
            if (!parent || parent.deleted !== null) {
              throw new FileError(
                "NotFound",
                target.name,
                `Cannot restore "${target.name}" because its parent directory no longer exists.`,
              );
            }
            if (!parent.folder) {
              throw new FileError(
                "NotADirectory",
                target.name,
                `Cannot restore "${target.name}" into a non-directory parent.`,
              );
            }
          }
          const clash = this.findLiveChild(work, target.parent, target.name);
          const parentPathStr =
            target.parent === null ? "/" : this.pathOf(work, work.entries.get(target.parent)!);
          const restoredPath =
            parentPathStr === "/" ? `/${target.name}` : `${parentPathStr}/${target.name}`;
          if (clash) {
            throw new FileError(
              "AlreadyExists",
              restoredPath,
              `Cannot restore "${restoredPath}" because an entry already exists there.`,
            );
          }
          const group: MemEntry[] = [];
          for (const entry of work.entries.values()) {
            if (entry.deleted === delRevId) group.push(entry);
          }
          reserveLiveEntries(group.length, restoredPath);
          for (const entry of group) {
            entry.deleted = null;
            entry.modified = now;
          }
          addRevision({
            entryId: target.id,
            author,
            action: "restore",
            path: restoredPath,
            fromPath: null,
            contentId: target.contentId,
            replacedId: null,
          });
          const emitRestored = (entry: MemEntry) => {
            emit({ kind: "created", entry: this.toPublicEntry(work, entry) });
            if (entry.folder) {
              const restoredChildren = group
                .filter((candidate) => candidate.parent === entry.id)
                .sort(compareVfsEntries);
              for (const child of restoredChildren) emitRestored(child);
            }
          };
          emitRestored(target);
          deletesChanged = true;
          results.push(this.toPublicEntry(work, target));
          break;
        }
      }
    }

    this.state = work;
    if (notify) {
      for (const event of changes) {
        for (const listener of this.changeListeners) {
          try {
            listener(event);
          } catch {
            // Listener failures stay isolated.
          }
        }
      }
      if (deletesChanged) {
        for (const listener of this.deleteListeners) {
          try {
            listener();
          } catch {
            // Listener failures stay isolated.
          }
        }
      }
    }

    return { seq: this.state.seq, results, changes, deletesChanged };
  }

  private pruneDeletes(state: MemState): void {
    const deleteIds = new Set<number>();
    for (const entry of state.entries.values()) {
      if (entry.deleted !== null) deleteIds.add(entry.deleted);
    }
    const sorted = [...deleteIds].sort((a, b) => b - a);
    const expired = new Set(sorted.slice(this.limits.keepRecentDeletes));
    if (expired.size === 0) return;

    const expiredEntryIds = new Set<number>();
    for (const [id, entry] of state.entries) {
      if (entry.deleted !== null && expired.has(entry.deleted)) {
        expiredEntryIds.add(id);
        state.entries.delete(id);
      }
    }
    for (const rev of state.revisions) {
      if (expiredEntryIds.has(rev.entryId)) {
        rev.contentId = null;
        rev.replacedId = null;
      }
    }
    this.gcContents(state);
  }

  private gcContents(state: MemState): void {
    const referenced = new Set<number>();
    for (const entry of state.entries.values()) {
      if (entry.contentId !== null) referenced.add(entry.contentId);
    }
    for (const contentId of state.contents.keys()) {
      if (!referenced.has(contentId)) state.contents.delete(contentId);
    }
  }

  private findLiveChild(
    state: MemState,
    parentId: number | null,
    name: string,
  ): MemEntry | undefined {
    for (const entry of state.entries.values()) {
      if (entry.deleted === null && entry.parent === parentId && entry.name === name) {
        return entry;
      }
    }
    return undefined;
  }

  private childrenOf(state: MemState, parentId: number | null): MemEntry[] {
    const list: MemEntry[] = [];
    for (const entry of state.entries.values()) {
      if (entry.deleted === null && entry.parent === parentId) list.push(entry);
    }
    return list.sort(compareVfsEntries);
  }

  private pathOf(state: MemState, entry: MemEntry): string {
    const parts: string[] = [];
    let current: MemEntry | undefined = entry;
    while (current) {
      parts.push(current.name);
      current = current.parent === null ? undefined : state.entries.get(current.parent);
    }
    parts.reverse();
    return formatPath(parts);
  }

  private toPublicEntry(state: MemState, entry: MemEntry): VfsEntry {
    return {
      id: entry.id,
      parent: entry.parent,
      path: this.pathOf(state, entry),
      name: entry.name,
      folder: entry.folder,
      size: entry.size,
      version: entry.version,
      modified: entry.modified,
    };
  }

  private resolveLiveRaw(state: MemState, ref: VfsRef): MemEntry | null {
    if (typeof ref === "object" && ref !== null && "id" in ref) {
      if (ref.id === 0) return null;
      const found = state.entries.get(ref.id);
      if (!found || found.deleted !== null) {
        throw new FileError("NotFound", `#${ref.id}`, `Entry #${ref.id} was not found.`);
      }
      return found;
    }
    const rawPath = typeof ref === "string" ? ref : ref.path;
    const segments = parsePath(rawPath);
    if (segments.length === 0) return null;
    let parentId: number | null = null;
    let current: MemEntry | undefined;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const next = this.findLiveChild(state, parentId, seg);
      if (!next) {
        throw new FileError(
          "NotFound",
          formatPath(segments),
          `Path not found: "${formatPath(segments)}".`,
        );
      }
      if (i < segments.length - 1 && !next.folder) {
        throw new FileError(
          "NotADirectory",
          formatPath(segments.slice(0, i + 1)),
          `Not a directory: "${formatPath(segments.slice(0, i + 1))}".`,
        );
      }
      current = next;
      parentId = next.id;
    }
    return current!;
  }

  private resolveLive(state: MemState, ref: VfsRef): VfsEntry {
    const raw = this.resolveLiveRaw(state, ref);
    return raw ? this.toPublicEntry(state, raw) : rootVfsEntry();
  }
}
