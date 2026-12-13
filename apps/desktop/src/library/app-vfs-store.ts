import { Effect } from "effect";
import type { AppCheckpointSummary } from "../capabilities/migrations/contract.ts";
import type { MemoryVfsSerializedEntry } from "../capabilities/vfs/memory.ts";
import { FileError } from "../capabilities/vfs/paths.ts";
import {
  compareVfsEntries,
  rootVfsEntry,
  type AppVfsBackend,
  type VfsApplyResult,
  type VfsAuthor,
  type VfsChangeEvent,
  type VfsDeletedEntry,
  type VfsEntry,
  type VfsLimits,
  type VfsOp,
  type VfsReadRangeResult,
  type VfsReadResult,
  type VfsRef,
  type VfsRevision,
  type VfsSnapshot,
} from "../capabilities/vfs/types.ts";
import {
  captureCheckpointInTx,
  deleteCheckpointInTx,
  exportLiveSnapshotInTx,
  listCheckpointsInTx,
  pruneCheckpointsInTx,
  readCheckpointInTx,
  readLiveSeqInTx,
  replaceLiveVfsInTx,
  restoreCheckpointVfsInTx,
  validateMigratedEntries,
  type StoredCheckpoint,
} from "./app-vfs/checkpoints.ts";
import {
  gcUnreferencedContentsInTx,
  readContentBytesInTx,
  readContentRangeInTx,
} from "./app-vfs/chunks.ts";
import { runApplyTx } from "./app-vfs/ops.ts";
import {
  APP_VFS_SCHEMA_VERSION,
  DEFAULT_VFS_LIMITS,
  createAppVfsTables,
  mapRevision,
  resolveLiveRowInTx,
  rowToEntry,
  walkFromRows,
  type EntryRow,
  type RevisionRow,
  type Sql,
  type VfsDatabase,
} from "./app-vfs/schema.ts";

export { APP_VFS_SCHEMA_VERSION, createAppVfsTables, type StoredCheckpoint };

export class AppVfsStore implements AppVfsBackend {
  private readonly limits: VfsLimits;
  private readonly changeListeners = new Map<string, Set<(event: VfsChangeEvent) => void>>();
  private readonly globalChangeListeners = new Set<
    (tabId: string, event: VfsChangeEvent) => void
  >();
  private readonly deleteListeners = new Map<string, Set<() => void>>();
  private readonly globalDeleteListeners = new Set<(tabId: string) => void>();
  private pendingApply = Promise.resolve();

  constructor(
    private readonly database: VfsDatabase,
    limits: Partial<VfsLimits> = {},
  ) {
    this.limits = { ...DEFAULT_VFS_LIMITS, ...limits };
  }

  initialize(): Promise<void> {
    return this.database.run(createAppVfsTables(this.database.sql));
  }

  watch(tabId: string, listener: (event: VfsChangeEvent) => void): () => void {
    let set = this.changeListeners.get(tabId);
    if (!set) {
      set = new Set();
      this.changeListeners.set(tabId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.changeListeners.delete(tabId);
    };
  }

  onAnyChange(listener: (tabId: string, event: VfsChangeEvent) => void): () => void {
    this.globalChangeListeners.add(listener);
    return () => {
      this.globalChangeListeners.delete(listener);
    };
  }

  watchDeleted(tabId: string, listener: () => void): () => void {
    let set = this.deleteListeners.get(tabId);
    if (!set) {
      set = new Set();
      this.deleteListeners.set(tabId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.deleteListeners.delete(tabId);
    };
  }

  onAnyDeleted(listener: (tabId: string) => void): () => void {
    this.globalDeleteListeners.add(listener);
    return () => {
      this.globalDeleteListeners.delete(listener);
    };
  }

  async stat(tabId: string, ref: VfsRef): Promise<VfsEntry> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, ref);
        return row ? rowToEntry(row, path) : rootVfsEntry();
      }),
    );
  }

  async list(tabId: string, ref: VfsRef = "/"): Promise<VfsEntry[]> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, ref);
        if (row && row.folder !== 1) {
          return yield* Effect.fail(
            new FileError("NotADirectory", path, `Not a directory: "${path}".`),
          );
        }
        const parentId = row ? row.id : null;
        const rows =
          parentId === null
            ? yield* sql<EntryRow>`
                SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                FROM app_vfs_entries
                WHERE tab_id = ${tabId} AND parent IS NULL AND deleted IS NULL`
            : yield* sql<EntryRow>`
                SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                FROM app_vfs_entries
                WHERE tab_id = ${tabId} AND parent = ${parentId} AND deleted IS NULL`;
        const prefix = path === "/" ? "" : path;
        return rows
          .map((child) => rowToEntry(child, `${prefix}/${child.name}`))
          .sort(compareVfsEntries);
      }),
    );
  }

  async walk(tabId: string, ref: VfsRef = "/"): Promise<VfsEntry[]> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, ref);
        if (row && row.folder !== 1) {
          return yield* Effect.fail(
            new FileError("NotADirectory", path, `Not a directory: "${path}".`),
          );
        }
        const allLive = yield* sql<EntryRow>`
          SELECT id, parent, name, folder, content_id, size, version, modified, deleted
          FROM app_vfs_entries
          WHERE tab_id = ${tabId} AND deleted IS NULL`;
        return walkFromRows(allLive, row ? row.id : null, path);
      }),
    );
  }

  async read(tabId: string, ref: VfsRef, limit?: number): Promise<VfsReadResult> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, ref);
        if (!row || row.folder === 1) {
          return yield* Effect.fail(
            new FileError("IsADirectory", path, `Cannot read directory: "${path}".`),
          );
        }
        if (limit !== undefined) {
          if (!Number.isInteger(limit) || limit < 0) {
            return yield* Effect.fail(
              new FileError("InvalidOperation", path, "Read limit must be a non-negative integer."),
            );
          }
          if (row.size > limit) {
            return yield* Effect.fail(
              new FileError(
                "FileTooLarge",
                path,
                `File "${path}" (${row.size} bytes) exceeds read limit of ${limit} bytes.`,
              ),
            );
          }
        }
        const entry = rowToEntry(row, path);
        if (row.size === 0 || row.content_id === null) {
          return { entry, bytes: new Uint8Array(0) };
        }
        const bytes = yield* readContentBytesInTx(sql, tabId, row.content_id, row.size);
        return { entry, bytes };
      }),
    );
  }

  async readRange(
    tabId: string,
    ref: VfsRef,
    start: number,
    length: number,
  ): Promise<VfsReadRangeResult> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, ref);
        if (!row || row.folder === 1) {
          return yield* Effect.fail(
            new FileError("IsADirectory", path, `Cannot read directory: "${path}".`),
          );
        }
        if (!Number.isInteger(start) || start < 0 || !Number.isInteger(length) || length < 0) {
          return yield* Effect.fail(
            new FileError(
              "InvalidOperation",
              path,
              "Range start and length must be non-negative integers.",
            ),
          );
        }
        const entry = rowToEntry(row, path);
        if (start >= row.size || length === 0 || row.content_id === null) {
          return { entry, start, bytes: new Uint8Array(0), totalSize: row.size };
        }
        const bytes = yield* readContentRangeInTx(
          sql,
          tabId,
          row.content_id,
          row.size,
          start,
          length,
        );
        return { entry, start, bytes, totalSize: row.size };
      }),
    );
  }

  async history(tabId: string, ref: VfsRef): Promise<VfsRevision[]> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        let entryId: number;
        if (typeof ref === "object" && ref !== null && "id" in ref) {
          if (ref.id === 0) {
            return yield* Effect.fail(
              new FileError("InvalidOperation", "/", "Root directory has no revision history."),
            );
          }
          const [existsEntry] = yield* sql<{ id: number }>`
            SELECT id FROM app_vfs_entries WHERE tab_id = ${tabId} AND id = ${ref.id}`;
          const [existsRev] = yield* sql<{ id: number }>`
            SELECT id FROM app_vfs_revisions WHERE tab_id = ${tabId} AND entry_id = ${ref.id} LIMIT 1`;
          if (!existsEntry && !existsRev) {
            return yield* Effect.fail(
              new FileError("NotFound", `#${ref.id}`, `Entry #${ref.id} was not found.`),
            );
          }
          entryId = ref.id;
        } else {
          const { row } = yield* resolveLiveRowInTx(sql, tabId, ref);
          if (!row) {
            return yield* Effect.fail(
              new FileError("InvalidOperation", "/", "Root directory has no revision history."),
            );
          }
          entryId = row.id;
        }
        const rows = yield* sql<RevisionRow>`
          SELECT id, entry_id, author, action, path, from_path, content_id, replaced_id, created_at
          FROM app_vfs_revisions
          WHERE tab_id = ${tabId} AND entry_id = ${entryId}
          ORDER BY id ASC`;
        return rows.map(mapRevision);
      }),
    );
  }

  async snapshot(tabId: string): Promise<VfsSnapshot> {
    const { sql, run } = this.database;
    return run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [state] = yield* sql<{ seq: number }>`
            SELECT seq FROM app_vfs_state WHERE tab_id = ${tabId}`;
          const allLive = yield* sql<EntryRow>`
            SELECT id, parent, name, folder, content_id, size, version, modified, deleted
            FROM app_vfs_entries
            WHERE tab_id = ${tabId} AND deleted IS NULL`;
          return {
            seq: state?.seq ?? 0,
            entries: walkFromRows(allLive, null, "/"),
          };
        }),
      ),
    );
  }

  async recentDeletes(tabId: string): Promise<VfsDeletedEntry[]> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const rows = yield* sql<{
          id: number;
          deleted: number;
          name: string;
          folder: number;
          size: number;
          modified: number;
          rev_path: string;
          rev_author: string;
          rev_created_at: number;
          item_count: number;
        }>`
          SELECT
            e.id,
            e.deleted,
            e.name,
            e.folder,
            e.size,
            e.modified,
            r.path AS rev_path,
            r.author AS rev_author,
            r.created_at AS rev_created_at,
            (SELECT count(*) FROM app_vfs_entries c WHERE c.tab_id = e.tab_id AND c.deleted = e.deleted) AS item_count
          FROM app_vfs_entries e
          JOIN app_vfs_revisions r
            ON r.tab_id = e.tab_id AND r.id = e.deleted AND r.entry_id = e.id AND r.action = 'delete'
          WHERE e.tab_id = ${tabId} AND e.deleted IS NOT NULL
          ORDER BY e.deleted DESC`;
        return rows.map((row) => ({
          id: row.id,
          deleteRevisionId: row.deleted,
          path: row.rev_path,
          name: row.name,
          folder: row.folder === 1,
          size: row.size,
          deletedAt: row.rev_created_at,
          author: row.rev_author,
          itemCount: Number(row.item_count),
        }));
      }),
    );
  }

  async usage(
    tabId: string,
  ): Promise<{ liveBytes: number; totalBytes: number; fileCount: number }> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const [live] = yield* sql<{ live_bytes: number; file_count: number }>`
          SELECT coalesce(sum(size), 0) AS live_bytes, count(*) AS file_count
          FROM app_vfs_entries
          WHERE tab_id = ${tabId} AND folder = 0 AND deleted IS NULL`;
        const [total] = yield* sql<{ total_bytes: number }>`
          SELECT coalesce(sum(size), 0) AS total_bytes
          FROM app_vfs_contents
          WHERE tab_id = ${tabId}`;
        return {
          liveBytes: Number(live.live_bytes),
          totalBytes: Number(total.total_bytes),
          fileCount: Number(live.file_count),
        };
      }),
    );
  }

  apply(tabId: string, ops: readonly VfsOp[], author: VfsAuthor): Promise<VfsApplyResult> {
    return this.serialize(async () => {
      const { sql, run } = this.database;
      const applied = await run(
        sql.withTransaction(
          runApplyTx(sql, { tabId, ops, author, limits: this.limits, now: Date.now() }),
        ),
      );
      this.emitChanges(tabId, applied.changes, applied.deletesChanged);
      return applied;
    });
  }

  /** Serializes a VFS-wide transaction (such as migration swap or checkpoint restore) with normal writes. */
  serialize<T>(taskFn: () => Promise<T>): Promise<T> {
    const task = this.pendingApply.then(taskFn);
    this.pendingApply = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  /**
   * Runs a serialized transaction over `app_vfs_*` and emits a live VFS reset notification
   * directly from `AppVfsStore` after commit whenever a bulk swap or checkpoint restore occurred.
   */
  withExclusiveTransaction<T>(
    tabId: string,
    work: (sql: Sql, markReset: (seq: number) => void) => Effect.Effect<T, unknown>,
  ): Promise<T> {
    return this.serialize(async () => {
      const { sql, run } = this.database;
      let resetSeq: number | null = null;
      const markReset = (seq: number) => {
        resetSeq = seq;
      };
      const result = await run(sql.withTransaction(work(sql, markReset)));
      if (resetSeq !== null) {
        this.emitReset(tabId, resetSeq);
      }
      return result;
    });
  }

  listCheckpoints(tabId: string): Promise<AppCheckpointSummary[]> {
    return this.database.run(listCheckpointsInTx(this.database.sql, tabId));
  }

  exportLiveSnapshotInTx(sql: Sql, tabId: string) {
    return exportLiveSnapshotInTx(sql, tabId);
  }

  readLiveSeqInTx(sql: Sql, tabId: string) {
    return readLiveSeqInTx(sql, tabId);
  }

  validateMigratedEntries(migratedEntries: readonly MemoryVfsSerializedEntry[]) {
    return validateMigratedEntries(migratedEntries, this.limits);
  }

  readCheckpointInTx(sql: Sql, tabId: string, checkpointId: number) {
    return readCheckpointInTx(sql, tabId, checkpointId);
  }

  captureCheckpointInTx(
    sql: Sql,
    input: {
      tabId: string;
      label: string;
      codeVersion: number;
      dataVersion: number;
      codeContentJson: string;
      now: number;
    },
  ) {
    return captureCheckpointInTx(sql, input);
  }

  replaceLiveVfsInTx(
    sql: Sql,
    input: {
      tabId: string;
      expectedVfsSeq?: number;
      migratedEntries: readonly MemoryVfsSerializedEntry[];
      now: number;
    },
  ) {
    return replaceLiveVfsInTx(sql, { ...input, limits: this.limits });
  }

  restoreCheckpointVfsInTx(sql: Sql, input: { tabId: string; checkpointId: number; now: number }) {
    return restoreCheckpointVfsInTx(sql, input);
  }

  pruneCheckpointsInTx(sql: Sql, tabId: string, maxCheckpoints: number) {
    return pruneCheckpointsInTx(sql, tabId, maxCheckpoints);
  }

  deleteCheckpointInTx(sql: Sql, tabId: string, checkpointId: number) {
    return deleteCheckpointInTx(sql, tabId, checkpointId);
  }

  gcUnreferencedContentsInTx(sql: Sql, tabId: string) {
    return gcUnreferencedContentsInTx(sql, tabId);
  }

  private emitChanges(tabId: string, changes: readonly VfsChangeEvent[], deletesChanged: boolean) {
    if (changes.length > 0) {
      const tabListeners = this.changeListeners.get(tabId);
      for (const event of changes) {
        if (tabListeners) {
          for (const listener of tabListeners) {
            try {
              listener(event);
            } catch {
              // Isolate watcher exceptions.
            }
          }
        }
        for (const listener of this.globalChangeListeners) {
          try {
            listener(tabId, event);
          } catch {
            // Isolate watcher exceptions.
          }
        }
      }
    }
    if (deletesChanged) {
      this.emitDeletesChanged(tabId);
    }
  }

  private emitReset(tabId: string, seq: number): void {
    const event: VfsChangeEvent = {
      seq,
      change: { kind: "deleted", id: 0, path: "/", folder: true },
    };
    this.emitChanges(tabId, [event], true);
  }

  private emitDeletesChanged(tabId: string): void {
    const listeners = this.deleteListeners.get(tabId);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // Isolate watcher exceptions.
        }
      }
    }
    for (const listener of this.globalDeleteListeners) {
      try {
        listener(tabId);
      } catch {
        // Isolate watcher exceptions.
      }
    }
  }
}
