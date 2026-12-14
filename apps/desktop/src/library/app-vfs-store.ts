import { Effect } from "effect";
import type { AppCheckpointSummary, VfsDiff } from "../capabilities/migrations/contract.ts";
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
  cloneVolumeInTx,
  commitVolumeToLiveInTx,
  deleteCheckpointInTx,
  deleteVolumeInTx,
  diffVolumesInTx,
  listCheckpointsInTx,
  pruneCheckpointsInTx,
  readCheckpointInTx,
  readLiveSeqInTx,
  readVolumeMetadataInTx,
  restoreCheckpointInTx,
  type StoredCheckpoint,
  type StoredVolumeInfo,
} from "./app-vfs/checkpoints.ts";
import {
  gcUnreferencedContentsInTx,
  readContentBytesInTx,
  readContentRangeInTx,
} from "./app-vfs/chunks.ts";
import { runApplyTx } from "./app-vfs/ops.ts";
import {
  APP_VFS_SCHEMA_VERSION,
  APP_VFS_VOLUME_SCHEMA_VERSION,
  DEFAULT_VFS_LIMITS,
  LIVE_VOLUME_ID,
  STAGING_VOLUME_ID,
  checkpointVolumeId,
  createAppVfsTables,
  mapRevision,
  migrateAppVfsToVolumes,
  migrateVolumeId,
  resolveLiveRowInTx,
  rowToEntry,
  smokeVolumeId,
  walkFromRows,
  type EntryRow,
  type RevisionRow,
  type Sql,
  type VfsDatabase,
} from "./app-vfs/schema.ts";

export {
  APP_VFS_SCHEMA_VERSION,
  APP_VFS_VOLUME_SCHEMA_VERSION,
  LIVE_VOLUME_ID,
  STAGING_VOLUME_ID,
  checkpointVolumeId,
  createAppVfsTables,
  migrateAppVfsToVolumes,
  migrateVolumeId,
  smokeVolumeId,
  type StoredCheckpoint,
  type StoredVolumeInfo,
};

export class AppVfsStore implements AppVfsBackend {
  private readonly limits: VfsLimits;
  private readonly changeListeners = new Map<string, Set<(event: VfsChangeEvent) => void>>();
  private readonly globalChangeListeners = new Set<
    (tabId: string, event: VfsChangeEvent) => void
  >();
  private readonly volumeChangeListeners = new Map<string, Set<(tabId: string) => void>>();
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

  migrateToVolumes(): Promise<void> {
    return migrateAppVfsToVolumes(this.database);
  }

  watch(tabId: string, listener: (event: VfsChangeEvent) => void): () => void {
    return this.watchVolume(tabId, LIVE_VOLUME_ID, listener);
  }

  watchVolume(
    tabId: string,
    volumeId: string,
    listener: (event: VfsChangeEvent) => void,
  ): () => void {
    const key = `${tabId}\0${volumeId}`;
    let set = this.changeListeners.get(key);
    if (!set) {
      set = new Set();
      this.changeListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.changeListeners.delete(key);
    };
  }

  onAnyChange(listener: (tabId: string, event: VfsChangeEvent) => void): () => void {
    this.globalChangeListeners.add(listener);
    return () => {
      this.globalChangeListeners.delete(listener);
    };
  }

  onVolumeChange(volumeId: string, listener: (tabId: string) => void): () => void {
    let set = this.volumeChangeListeners.get(volumeId);
    if (!set) {
      set = new Set();
      this.volumeChangeListeners.set(volumeId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.volumeChangeListeners.delete(volumeId);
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

  /**
   * Returns a tab-scoped `AppVfsBackend` bound to a specific volume (`"live"`, `"staging"`,
   * `"migrate:<runId>"`, `"smoke:<runId>"`, or `"checkpoint:<id>"`) so `dispatchVfsMethod`,
   * agent `vfs_*` tools, and migration runners share the exact same SQLite implementation.
   */
  volumeBackend(expectedTabId: string, volumeId: string): AppVfsBackend {
    const checkTab = (tabId: string) => {
      if (tabId !== expectedTabId) {
        throw new FileError("InvalidOperation", "/", "VFS volume belongs to another tab.");
      }
    };
    return {
      stat: (tabId, ref) => {
        checkTab(tabId);
        return this.stat(tabId, ref, volumeId);
      },
      list: (tabId, ref = "/") => {
        checkTab(tabId);
        return this.list(tabId, ref, volumeId);
      },
      walk: (tabId, ref = "/") => {
        checkTab(tabId);
        return this.walk(tabId, ref, volumeId);
      },
      read: (tabId, ref, limit) => {
        checkTab(tabId);
        return this.read(tabId, ref, limit, volumeId);
      },
      readRange: (tabId, ref, start, length) => {
        checkTab(tabId);
        return this.readRange(tabId, ref, start, length, volumeId);
      },
      history: (tabId, ref) => {
        checkTab(tabId);
        return this.history(tabId, ref, volumeId);
      },
      snapshot: (tabId) => {
        checkTab(tabId);
        return this.snapshot(tabId, volumeId);
      },
      recentDeletes: (tabId) => {
        checkTab(tabId);
        return this.recentDeletes(tabId, volumeId);
      },
      apply: (tabId, ops, author) => {
        checkTab(tabId);
        return this.apply(tabId, ops, author, volumeId);
      },
      watch: (tabId, listener) => {
        checkTab(tabId);
        return this.watchVolume(tabId, volumeId, listener);
      },
      watchDeleted: (tabId, listener) => {
        checkTab(tabId);
        return volumeId === LIVE_VOLUME_ID ? this.watchDeleted(tabId, listener) : () => {};
      },
    };
  }

  async stat(tabId: string, ref: VfsRef, volumeId = LIVE_VOLUME_ID): Promise<VfsEntry> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, volumeId, ref);
        return row ? rowToEntry(row, path) : rootVfsEntry();
      }),
    );
  }

  async list(tabId: string, ref: VfsRef = "/", volumeId = LIVE_VOLUME_ID): Promise<VfsEntry[]> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, volumeId, ref);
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
                WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND parent IS NULL AND deleted IS NULL`
            : yield* sql<EntryRow>`
                SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                FROM app_vfs_entries
                WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND parent = ${parentId} AND deleted IS NULL`;
        const prefix = path === "/" ? "" : path;
        return rows
          .map((child) => rowToEntry(child, `${prefix}/${child.name}`))
          .sort(compareVfsEntries);
      }),
    );
  }

  async walk(tabId: string, ref: VfsRef = "/", volumeId = LIVE_VOLUME_ID): Promise<VfsEntry[]> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, volumeId, ref);
        if (row && row.folder !== 1) {
          return yield* Effect.fail(
            new FileError("NotADirectory", path, `Not a directory: "${path}".`),
          );
        }
        const allLive = yield* sql<EntryRow>`
          SELECT id, parent, name, folder, content_id, size, version, modified, deleted
          FROM app_vfs_entries
          WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND deleted IS NULL`;
        return walkFromRows(allLive, row ? row.id : null, path);
      }),
    );
  }

  async read(
    tabId: string,
    ref: VfsRef,
    limit?: number,
    volumeId = LIVE_VOLUME_ID,
  ): Promise<VfsReadResult> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, volumeId, ref);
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
    volumeId = LIVE_VOLUME_ID,
  ): Promise<VfsReadRangeResult> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolveLiveRowInTx(sql, tabId, volumeId, ref);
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

  async history(tabId: string, ref: VfsRef, volumeId = LIVE_VOLUME_ID): Promise<VfsRevision[]> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        if (volumeId !== LIVE_VOLUME_ID) {
          const { row } = yield* resolveLiveRowInTx(sql, tabId, volumeId, ref);
          if (!row) {
            return yield* Effect.fail(
              new FileError("InvalidOperation", "/", "Root directory has no revision history."),
            );
          }
          return [];
        }
        let entryId: number;
        if (typeof ref === "object" && ref !== null && "id" in ref) {
          if (ref.id === 0) {
            return yield* Effect.fail(
              new FileError("InvalidOperation", "/", "Root directory has no revision history."),
            );
          }
          const [existsEntry] = yield* sql<{ id: number }>`
            SELECT id FROM app_vfs_entries
            WHERE tab_id = ${tabId} AND volume_id = ${LIVE_VOLUME_ID} AND id = ${ref.id}`;
          const [existsRev] = yield* sql<{ id: number }>`
            SELECT id FROM app_vfs_revisions WHERE tab_id = ${tabId} AND entry_id = ${ref.id} LIMIT 1`;
          if (!existsEntry && !existsRev) {
            return yield* Effect.fail(
              new FileError("NotFound", `#${ref.id}`, `Entry #${ref.id} was not found.`),
            );
          }
          entryId = ref.id;
        } else {
          const { row } = yield* resolveLiveRowInTx(sql, tabId, LIVE_VOLUME_ID, ref);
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

  async snapshot(tabId: string, volumeId = LIVE_VOLUME_ID): Promise<VfsSnapshot> {
    const { sql, run } = this.database;
    return run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [volume] = yield* sql<{ seq: number }>`
            SELECT seq FROM app_vfs_volumes
            WHERE tab_id = ${tabId} AND volume_id = ${volumeId}`;
          const allLive = yield* sql<EntryRow>`
            SELECT id, parent, name, folder, content_id, size, version, modified, deleted
            FROM app_vfs_entries
            WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND deleted IS NULL`;
          return {
            seq: volume?.seq ?? 0,
            entries: walkFromRows(allLive, null, "/"),
          };
        }),
      ),
    );
  }

  async recentDeletes(tabId: string, volumeId = LIVE_VOLUME_ID): Promise<VfsDeletedEntry[]> {
    if (volumeId !== LIVE_VOLUME_ID) return [];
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
            (
              SELECT count(*) FROM app_vfs_entries c
              WHERE c.tab_id = e.tab_id AND c.volume_id = e.volume_id AND c.deleted = e.deleted
            ) AS item_count
          FROM app_vfs_entries e
          JOIN app_vfs_revisions r
            ON r.tab_id = e.tab_id AND r.id = e.deleted AND r.entry_id = e.id AND r.action = 'delete'
          WHERE e.tab_id = ${tabId} AND e.volume_id = ${LIVE_VOLUME_ID} AND e.deleted IS NOT NULL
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
    volumeId = LIVE_VOLUME_ID,
  ): Promise<{ liveBytes: number; totalBytes: number; fileCount: number }> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const [live] = yield* sql<{ live_bytes: number; file_count: number }>`
          SELECT coalesce(sum(size), 0) AS live_bytes, count(*) AS file_count
          FROM app_vfs_entries
          WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND folder = 0 AND deleted IS NULL`;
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

  apply(
    tabId: string,
    ops: readonly VfsOp[],
    author: VfsAuthor,
    volumeId = LIVE_VOLUME_ID,
  ): Promise<VfsApplyResult> {
    return this.serialize(async () => {
      const { sql, run } = this.database;
      const applied = await run(
        sql.withTransaction(
          runApplyTx(sql, { tabId, volumeId, ops, author, limits: this.limits, now: Date.now() }),
        ),
      );
      this.emitChanges(tabId, volumeId, applied.changes, applied.deletesChanged);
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

  readVolumeMetadata(tabId: string, volumeId: string): Promise<StoredVolumeInfo | null> {
    return this.database.run(readVolumeMetadataInTx(this.database.sql, tabId, volumeId));
  }

  cloneVolume(
    tabId: string,
    sourceVolumeId: string,
    targetVolumeId: string,
    options: { now?: number; metadata?: unknown } = {},
  ): Promise<{ sourceSeq: number; entryCount: number }> {
    return this.serialize(() =>
      this.database.run(
        this.database.sql.withTransaction(
          cloneVolumeInTx(this.database.sql, tabId, sourceVolumeId, targetVolumeId, {
            now: options.now ?? Date.now(),
            metadata: options.metadata ?? null,
          }),
        ),
      ),
    );
  }

  deleteVolume(tabId: string, volumeId: string): Promise<boolean> {
    return this.serialize(() =>
      this.database.run(
        this.database.sql.withTransaction(deleteVolumeInTx(this.database.sql, tabId, volumeId)),
      ),
    );
  }

  diffVolumes(tabId: string, baseVolumeId: string, targetVolumeId: string): Promise<VfsDiff> {
    return this.database.run(
      this.database.sql.withTransaction(
        diffVolumesInTx(this.database.sql, tabId, baseVolumeId, targetVolumeId),
      ),
    );
  }

  listCheckpoints(tabId: string): Promise<AppCheckpointSummary[]> {
    return this.database.run(listCheckpointsInTx(this.database.sql, tabId));
  }

  readLiveSeqInTx(sql: Sql, tabId: string) {
    return readLiveSeqInTx(sql, tabId);
  }

  cloneVolumeInTx(
    sql: Sql,
    tabId: string,
    sourceVolumeId: string,
    targetVolumeId: string,
    options: { now: number; metadata?: unknown },
  ) {
    return cloneVolumeInTx(sql, tabId, sourceVolumeId, targetVolumeId, options);
  }

  deleteVolumeInTx(sql: Sql, tabId: string, volumeId: string) {
    return deleteVolumeInTx(sql, tabId, volumeId);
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

  commitVolumeToLiveInTx(
    sql: Sql,
    input: {
      tabId: string;
      sourceVolumeId: string;
      expectedLiveSeq?: number;
      label: string;
      codeVersion: number;
      dataVersion: number;
      codeContentJson: string;
      maxCheckpoints: number;
      now: number;
    },
  ) {
    return commitVolumeToLiveInTx(sql, input);
  }

  restoreCheckpointInTx(sql: Sql, input: { tabId: string; checkpointId: number; now: number }) {
    return restoreCheckpointInTx(sql, input);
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

  private emitChanges(
    tabId: string,
    volumeId: string,
    changes: readonly VfsChangeEvent[],
    deletesChanged: boolean,
  ) {
    if (changes.length > 0) {
      const volumeListeners = this.changeListeners.get(`${tabId}\0${volumeId}`);
      for (const event of changes) {
        if (volumeListeners) {
          for (const listener of volumeListeners) {
            try {
              listener(event);
            } catch {
              // Isolate watcher exceptions.
            }
          }
        }
        if (volumeId === LIVE_VOLUME_ID) {
          for (const listener of this.globalChangeListeners) {
            try {
              listener(tabId, event);
            } catch {
              // Isolate watcher exceptions.
            }
          }
        }
      }
      const perVolume = this.volumeChangeListeners.get(volumeId);
      if (perVolume) {
        for (const listener of perVolume) {
          try {
            listener(tabId);
          } catch {
            // Isolate watcher exceptions.
          }
        }
      }
    }
    if (volumeId === LIVE_VOLUME_ID && deletesChanged) {
      this.emitDeletesChanged(tabId);
    }
  }

  private emitReset(tabId: string, seq: number): void {
    const event: VfsChangeEvent = {
      seq,
      change: { kind: "deleted", id: 0, path: "/", folder: true },
    };
    this.emitChanges(tabId, LIVE_VOLUME_ID, [event], true);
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
