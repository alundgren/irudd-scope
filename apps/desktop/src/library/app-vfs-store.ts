import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import {
  CHUNK_BYTES,
  FileError,
  MAX_APP_BYTES,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  RECENT_DELETES,
  formatPath,
  parsePath,
  validateSegment,
} from "../capabilities/vfs/paths.ts";
import {
  compareVfsEntries,
  rootVfsEntry,
  type AppVfsBackend,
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
  type VfsSnapshot,
} from "../capabilities/vfs/types.ts";

export const APP_VFS_SCHEMA_VERSION = 23;

const DEFAULT_LIMITS: VfsLimits = {
  maxFileBytes: MAX_FILE_BYTES,
  maxAppBytes: MAX_APP_BYTES,
  keepRecentDeletes: RECENT_DELETES,
  maxEntries: MAX_ENTRIES,
};

type Database = {
  sql: SqliteClient.SqliteClient;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

type EntryRow = {
  id: number;
  parent: number | null;
  name: string;
  folder: number;
  content_id: number | null;
  size: number;
  version: number;
  modified: number;
  deleted: number | null;
};

type RevisionRow = {
  id: number;
  entry_id: number;
  author: string;
  action: VfsAction;
  path: string;
  from_path: string | null;
  content_id: number | null;
  replaced_id: number | null;
  created_at: number;
};

type StateRow = {
  next_entry_id: number;
  next_content_id: number;
  next_revision_id: number;
  seq: number;
};

function tryParsePath(raw: string): Effect.Effect<string[], FileError> {
  return Effect.try({
    try: () => parsePath(raw),
    catch: (error) =>
      error instanceof FileError
        ? error
        : new FileError("InvalidPath", String(raw), "Invalid path."),
  });
}

function tryValidateSegment(segment: string): Effect.Effect<string, FileError> {
  return Effect.try({
    try: () => validateSegment(segment, segment),
    catch: (error) =>
      error instanceof FileError
        ? error
        : new FileError("InvalidPath", String(segment), "Invalid name."),
  });
}

function mapRevision(row: RevisionRow): VfsRevision {
  return {
    id: row.id,
    entryId: row.entry_id,
    author: row.author,
    action: row.action,
    path: row.path,
    fromPath: row.from_path,
    contentId: row.content_id,
    replacedId: row.replaced_id,
    createdAt: row.created_at,
  };
}

export function createAppVfsTables(sql: SqliteClient.SqliteClient) {
  return sql.withTransaction(
    Effect.gen(function* () {
      const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      const existing = yield* sql<{
        name: string;
      }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_vfs_entries'`;
      if (user_version >= APP_VFS_SCHEMA_VERSION && existing.length > 0) {
        yield* sql`CREATE INDEX IF NOT EXISTS app_vfs_entries_content_idx
          ON app_vfs_entries(tab_id, content_id)
          WHERE content_id IS NOT NULL`;
        return;
      }

      yield* sql`CREATE TABLE IF NOT EXISTS app_vfs_state (
        tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE,
        next_entry_id INTEGER NOT NULL DEFAULT 1 CHECK (next_entry_id >= 1),
        next_content_id INTEGER NOT NULL DEFAULT 1 CHECK (next_content_id >= 1),
        next_revision_id INTEGER NOT NULL DEFAULT 1 CHECK (next_revision_id >= 1),
        seq INTEGER NOT NULL DEFAULT 0 CHECK (seq >= 0)
      ) STRICT`;

      yield* sql`CREATE TABLE IF NOT EXISTS app_vfs_contents (
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        id INTEGER NOT NULL CHECK (id >= 1),
        size INTEGER NOT NULL CHECK (size >= 0),
        sha256 TEXT NOT NULL,
        PRIMARY KEY (tab_id, id)
      ) STRICT`;

      yield* sql`CREATE TABLE IF NOT EXISTS app_vfs_chunks (
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        content_id INTEGER NOT NULL CHECK (content_id >= 1),
        idx INTEGER NOT NULL CHECK (idx >= 0),
        data BLOB NOT NULL,
        PRIMARY KEY (tab_id, content_id, idx),
        FOREIGN KEY (tab_id, content_id) REFERENCES app_vfs_contents(tab_id, id) ON DELETE CASCADE
      ) STRICT`;

      yield* sql`CREATE TABLE IF NOT EXISTS app_vfs_entries (
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        id INTEGER NOT NULL CHECK (id >= 1),
        parent INTEGER,
        name TEXT NOT NULL,
        folder INTEGER NOT NULL CHECK (folder IN (0, 1)),
        content_id INTEGER,
        size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
        version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
        modified INTEGER NOT NULL,
        deleted INTEGER,
        PRIMARY KEY (tab_id, id),
        FOREIGN KEY (tab_id, parent) REFERENCES app_vfs_entries(tab_id, id) ON DELETE CASCADE,
        FOREIGN KEY (tab_id, content_id) REFERENCES app_vfs_contents(tab_id, id) ON DELETE CASCADE
      ) STRICT`;

      yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS app_vfs_entries_live_name_idx
        ON app_vfs_entries(tab_id, coalesce(parent, -1), name)
        WHERE deleted IS NULL`;

      yield* sql`CREATE INDEX IF NOT EXISTS app_vfs_entries_deleted_idx
        ON app_vfs_entries(tab_id, deleted)`;
      yield* sql`CREATE INDEX IF NOT EXISTS app_vfs_entries_content_idx
        ON app_vfs_entries(tab_id, content_id)
        WHERE content_id IS NOT NULL`;

      yield* sql`CREATE TABLE IF NOT EXISTS app_vfs_revisions (
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        id INTEGER NOT NULL CHECK (id >= 1),
        entry_id INTEGER NOT NULL CHECK (entry_id >= 1),
        author TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('create', 'write', 'rename', 'move', 'copy', 'delete', 'replace', 'restore')),
        path TEXT NOT NULL,
        from_path TEXT,
        content_id INTEGER,
        replaced_id INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tab_id, id)
      ) STRICT`;

      yield* sql`CREATE INDEX IF NOT EXISTS app_vfs_revisions_entry_idx
        ON app_vfs_revisions(tab_id, entry_id)`;
      yield* sql`CREATE INDEX IF NOT EXISTS app_vfs_revisions_content_idx
        ON app_vfs_revisions(tab_id, content_id)`;
      yield* sql`CREATE INDEX IF NOT EXISTS app_vfs_revisions_replaced_idx
        ON app_vfs_revisions(tab_id, replaced_id)`;

      if (user_version < APP_VFS_SCHEMA_VERSION) {
        yield* sql`PRAGMA user_version = ${sql.literal(String(APP_VFS_SCHEMA_VERSION))}`;
      }
    }),
  );
}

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
    private readonly database: Database,
    limits: Partial<VfsLimits> = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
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

  private resolveLiveRow(sql: SqliteClient.SqliteClient, tabId: string, ref: VfsRef) {
    return Effect.gen(function* () {
      if (typeof ref === "object" && ref !== null && "id" in ref) {
        if (ref.id === 0) return { row: null, path: "/" };
        const [row] = yield* sql<EntryRow>`
          SELECT id, parent, name, folder, content_id, size, version, modified, deleted
          FROM app_vfs_entries
          WHERE tab_id = ${tabId} AND id = ${ref.id} AND deleted IS NULL`;
        if (!row) {
          return yield* Effect.fail(
            new FileError("NotFound", `#${ref.id}`, `Entry #${ref.id} was not found.`),
          );
        }
        const path = yield* pathForRow(sql, tabId, row);
        return { row, path };
      }

      const rawPath = typeof ref === "string" ? ref : ref.path;
      const segments = yield* tryParsePath(rawPath);
      if (segments.length === 0) return { row: null, path: "/" };
      const fullPath = formatPath(segments);
      let parentId: number | null = null;
      let current: EntryRow | undefined;
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!;
        const nextRows: readonly EntryRow[] =
          parentId === null
            ? yield* sql<EntryRow>`
                SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                FROM app_vfs_entries
                WHERE tab_id = ${tabId} AND parent IS NULL AND name = ${seg} AND deleted IS NULL`
            : yield* sql<EntryRow>`
                SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                FROM app_vfs_entries
                WHERE tab_id = ${tabId} AND parent = ${parentId} AND name = ${seg} AND deleted IS NULL`;
        const next = nextRows[0];
        if (!next) {
          return yield* Effect.fail(
            new FileError("NotFound", fullPath, `Path not found: "${fullPath}".`),
          );
        }
        if (i < segments.length - 1 && next.folder !== 1) {
          const prefix = formatPath(segments.slice(0, i + 1));
          return yield* Effect.fail(
            new FileError("NotADirectory", prefix, `Not a directory: "${prefix}".`),
          );
        }
        current = next;
        parentId = next.id;
      }
      return { row: current!, path: fullPath };
    });
  }

  async stat(tabId: string, ref: VfsRef): Promise<VfsEntry> {
    const { sql, run } = this.database;
    const resolve = this.resolveLiveRow.bind(this);
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolve(sql, tabId, ref);
        return row ? rowToEntry(row, path) : rootVfsEntry();
      }),
    );
  }

  async list(tabId: string, ref: VfsRef = "/"): Promise<VfsEntry[]> {
    const { sql, run } = this.database;
    const resolve = this.resolveLiveRow.bind(this);
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolve(sql, tabId, ref);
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
    const resolve = this.resolveLiveRow.bind(this);
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolve(sql, tabId, ref);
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
    const resolve = this.resolveLiveRow.bind(this);
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolve(sql, tabId, ref);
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
        const chunks = yield* sql<{ data: Uint8Array }>`
          SELECT data FROM app_vfs_chunks
          WHERE tab_id = ${tabId} AND content_id = ${row.content_id}
          ORDER BY idx ASC`;
        const bytes = concatChunks(
          chunks.map((c) => c.data),
          row.size,
        );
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
    const resolve = this.resolveLiveRow.bind(this);
    return run(
      Effect.gen(function* () {
        const { row, path } = yield* resolve(sql, tabId, ref);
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
        const end = Math.min(row.size, start + length);
        const firstIdx = Math.floor(start / CHUNK_BYTES);
        const lastIdx = Math.floor((end - 1) / CHUNK_BYTES);
        const chunks = yield* sql<{ idx: number; data: Uint8Array }>`
          SELECT idx, data FROM app_vfs_chunks
          WHERE tab_id = ${tabId}
            AND content_id = ${row.content_id}
            AND idx >= ${firstIdx}
            AND idx <= ${lastIdx}
          ORDER BY idx ASC`;
        const out = new Uint8Array(end - start);
        let written = 0;
        for (const chunk of chunks) {
          const chunkStart = chunk.idx * CHUNK_BYTES;
          const sliceStart = Math.max(0, start - chunkStart);
          const sliceEnd = Math.min(chunk.data.byteLength, end - chunkStart);
          if (sliceEnd > sliceStart) {
            out.set(chunk.data.subarray(sliceStart, sliceEnd), written);
            written += sliceEnd - sliceStart;
          }
        }
        return { entry, start, bytes: out, totalSize: row.size };
      }),
    );
  }

  async history(tabId: string, ref: VfsRef): Promise<VfsRevision[]> {
    const { sql, run } = this.database;
    const resolve = this.resolveLiveRow.bind(this);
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
          const { row } = yield* resolve(sql, tabId, ref);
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
    return this.serialize(() => this.runApply(tabId, ops, author));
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

  /** Emits a sequence jump notification after a transactional VFS replacement so watchers reload. */
  notifyExternalReset(tabId: string, seq: number): void {
    const event: VfsChangeEvent = {
      seq,
      change: { kind: "deleted", id: 0, path: "/", folder: true },
    };
    const tabListeners = this.changeListeners.get(tabId);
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
    const delListeners = this.deleteListeners.get(tabId);
    if (delListeners) {
      for (const listener of delListeners) {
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

  private async runApply(
    tabId: string,
    ops: readonly VfsOp[],
    author: VfsAuthor,
  ): Promise<VfsApplyResult> {
    const { sql, run } = this.database;
    const limits = this.limits;
    const resolve = this.resolveLiveRow.bind(this);
    const now = Date.now();

    const applied = await run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [tabRow] = yield* sql<{ id: string }>`
            SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
          if (!tabRow) {
            return yield* Effect.fail(
              new FileError("InvalidOperation", "/", "This app tab is no longer open."),
            );
          }

          yield* sql`INSERT INTO app_vfs_state(tab_id) VALUES (${tabId}) ON CONFLICT(tab_id) DO NOTHING`;
          const [stateRow] = yield* sql<StateRow>`
            SELECT next_entry_id, next_content_id, next_revision_id, seq
            FROM app_vfs_state
            WHERE tab_id = ${tabId}`;

          let nextEntryId = stateRow.next_entry_id;
          let nextContentId = stateRow.next_content_id;
          let nextRevisionId = stateRow.next_revision_id;
          let seq = stateRow.seq;

          const [liveCountRow] = yield* sql<{ n: number }>`
            SELECT count(*) AS n
            FROM app_vfs_entries
            WHERE tab_id = ${tabId} AND deleted IS NULL`;
          let liveEntryCount = Number(liveCountRow.n);

          const changes: VfsChangeEvent[] = [];
          const results: (VfsEntry | null)[] = [];
          let deletesChanged = false;

          const reserveLiveEntries = (count: number, path: string) =>
            Effect.gen(function* () {
              if (liveEntryCount + count > limits.maxEntries) {
                return yield* Effect.fail(
                  new FileError(
                    "FileTooLarge",
                    path,
                    `App entry limit (${limits.maxEntries} entries) would be exceeded by "${path}".`,
                  ),
                );
              }
              liveEntryCount += count;
            });

          const gcUnreferencedContents = () =>
            sql`DELETE FROM app_vfs_contents
              WHERE tab_id = ${tabId}
                AND NOT EXISTS (
                  SELECT 1 FROM app_vfs_entries e
                  WHERE e.tab_id = app_vfs_contents.tab_id AND e.content_id = app_vfs_contents.id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM app_checkpoint_entries ce
                  WHERE ce.tab_id = app_vfs_contents.tab_id AND ce.content_id = app_vfs_contents.id
                )`;

          const clearEntryRevisionContentLinks = (entryId: number) =>
            sql`UPDATE app_vfs_revisions
              SET content_id = NULL, replaced_id = NULL
              WHERE tab_id = ${tabId} AND entry_id = ${entryId}`;

          const emit = (change: VfsChange) => {
            seq += 1;
            changes.push({ seq, change });
          };

          const insertRevision = (input: {
            entryId: number;
            action: VfsAction;
            path: string;
            fromPath: string | null;
            contentId: number | null;
            replacedId: number | null;
          }) =>
            Effect.gen(function* () {
              const id = nextRevisionId++;
              yield* sql`INSERT INTO app_vfs_revisions(
                  tab_id, id, entry_id, author, action, path, from_path, content_id, replaced_id, created_at
                ) VALUES (
                  ${tabId}, ${id}, ${input.entryId}, ${author}, ${input.action}, ${input.path},
                  ${input.fromPath}, ${input.contentId}, ${input.replacedId}, ${now}
                )`;
              return id;
            });

          const findLiveChild = (parentId: number | null, name: string) =>
            parentId === null
              ? sql<EntryRow>`
                  SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                  FROM app_vfs_entries
                  WHERE tab_id = ${tabId} AND parent IS NULL AND name = ${name} AND deleted IS NULL`
              : sql<EntryRow>`
                  SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                  FROM app_vfs_entries
                  WHERE tab_id = ${tabId} AND parent = ${parentId} AND name = ${name} AND deleted IS NULL`;

          const listLiveChildren = (parentId: number | null) =>
            Effect.gen(function* () {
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
              return [...rows].sort((a, b) =>
                compareVfsEntries(
                  { folder: a.folder === 1, name: a.name },
                  { folder: b.folder === 1, name: b.name },
                ),
              );
            });

          const storeContent = (
            bytes: Uint8Array,
            path: string,
            replacedContentId: number | null = null,
          ) =>
            Effect.gen(function* () {
              if (bytes.byteLength > limits.maxFileBytes) {
                return yield* Effect.fail(
                  new FileError(
                    "FileTooLarge",
                    path,
                    `File "${path}" (${bytes.byteLength} bytes) exceeds max file size of ${limits.maxFileBytes} bytes.`,
                  ),
                );
              }
              const [usageRow] = yield* sql<{ total: number }>`
                SELECT coalesce(sum(c.size), 0) AS total
                FROM app_vfs_contents c
                WHERE c.tab_id = ${tabId}
                  AND c.id IN (
                    SELECT DISTINCT content_id
                    FROM app_vfs_entries
                    WHERE tab_id = ${tabId} AND content_id IS NOT NULL
                  )`;
              let reclaimable = 0;
              if (replacedContentId !== null) {
                const [refs] = yield* sql<{ n: number }>`
                  SELECT count(*) AS n
                  FROM app_vfs_entries
                  WHERE tab_id = ${tabId} AND content_id = ${replacedContentId}`;
                if (Number(refs.n) <= 1) {
                  const [oldContent] = yield* sql<{ size: number }>`
                    SELECT size FROM app_vfs_contents
                    WHERE tab_id = ${tabId} AND id = ${replacedContentId}`;
                  reclaimable = oldContent ? Number(oldContent.size) : 0;
                }
              }
              if (Number(usageRow.total) - reclaimable + bytes.byteLength > limits.maxAppBytes) {
                return yield* Effect.fail(
                  new FileError(
                    "FileTooLarge",
                    path,
                    `App storage limit (${limits.maxAppBytes} bytes) would be exceeded by "${path}".`,
                  ),
                );
              }
              const contentId = nextContentId++;
              const sha256 = createHash("sha256").update(bytes).digest("hex");
              yield* sql`INSERT INTO app_vfs_contents(tab_id, id, size, sha256)
                VALUES (${tabId}, ${contentId}, ${bytes.byteLength}, ${sha256})`;
              for (
                let offset = 0, idx = 0;
                offset < bytes.byteLength;
                offset += CHUNK_BYTES, idx++
              ) {
                const chunk = bytes.subarray(
                  offset,
                  Math.min(bytes.byteLength, offset + CHUNK_BYTES),
                );
                yield* sql`INSERT INTO app_vfs_chunks(tab_id, content_id, idx, data)
                  VALUES (${tabId}, ${contentId}, ${idx}, ${chunk})`;
              }
              return contentId;
            });

          const ensureFolderPath = (segments: readonly string[], parents: boolean) =>
            Effect.gen(function* () {
              let parentId: number | null = null;
              for (let i = 0; i < segments.length; i++) {
                const name = segments[i]!;
                const currentPath = formatPath(segments.slice(0, i + 1));
                const foundRows: readonly EntryRow[] = yield* findLiveChild(parentId, name);
                const found = foundRows[0];
                if (found) {
                  if (found.folder !== 1) {
                    return yield* Effect.fail(
                      new FileError(
                        "NotADirectory",
                        currentPath,
                        `Parent path is a file, not a directory: "${currentPath}".`,
                      ),
                    );
                  }
                  parentId = found.id;
                  continue;
                }
                if (!parents) {
                  return yield* Effect.fail(
                    new FileError(
                      "NotFound",
                      currentPath,
                      `Parent directory does not exist: "${currentPath}".`,
                    ),
                  );
                }
                yield* reserveLiveEntries(1, currentPath);
                const id = nextEntryId++;
                yield* sql`INSERT INTO app_vfs_entries(
                    tab_id, id, parent, name, folder, content_id, size, version, modified, deleted
                  ) VALUES (${tabId}, ${id}, ${parentId}, ${name}, 1, NULL, 0, 0, ${now}, NULL)`;
                yield* insertRevision({
                  entryId: id,
                  action: "create",
                  path: currentPath,
                  fromPath: null,
                  contentId: null,
                  replacedId: null,
                });
                emit({
                  kind: "created",
                  entry: {
                    id,
                    parent: parentId,
                    path: currentPath,
                    name,
                    folder: true,
                    size: 0,
                    version: 0,
                    modified: now,
                  },
                });
                parentId = id;
              }
              return parentId;
            });

          const copyTree = (
            source: EntryRow,
            targetParent: number | null,
            targetName: string,
            srcPath: string,
            dstPath: string,
          ): Effect.Effect<VfsEntry, FileError> =>
            Effect.gen(function* () {
              yield* reserveLiveEntries(1, dstPath);
              const id = nextEntryId++;
              const version = source.folder === 1 ? 0 : 1;
              yield* sql`INSERT INTO app_vfs_entries(
                  tab_id, id, parent, name, folder, content_id, size, version, modified, deleted
                ) VALUES (
                  ${tabId}, ${id}, ${targetParent}, ${targetName}, ${source.folder},
                  ${source.content_id}, ${source.size}, ${version}, ${now}, NULL
                )`;
              yield* insertRevision({
                entryId: id,
                action: "copy",
                path: dstPath,
                fromPath: srcPath,
                contentId: source.content_id,
                replacedId: null,
              });
              const created: VfsEntry = {
                id,
                parent: targetParent,
                path: dstPath,
                name: targetName,
                folder: source.folder === 1,
                size: source.size,
                version,
                modified: now,
              };
              emit({ kind: "created", entry: created });
              if (source.folder === 1) {
                const children = yield* listLiveChildren(source.id);
                for (const child of children) {
                  yield* copyTree(
                    child,
                    id,
                    child.name,
                    `${srcPath}/${child.name}`,
                    `${dstPath}/${child.name}`,
                  );
                }
              }
              return created;
            }) as Effect.Effect<VfsEntry, FileError>;

          const pruneDeletes = () =>
            Effect.gen(function* () {
              const deleteRows = yield* sql<{ deleted: number }>`
                SELECT DISTINCT deleted FROM app_vfs_entries
                WHERE tab_id = ${tabId} AND deleted IS NOT NULL
                ORDER BY deleted DESC`;
              const expired = deleteRows.slice(limits.keepRecentDeletes).map((r) => r.deleted);
              if (expired.length === 0) return;

              const expiredJson = JSON.stringify(expired);
              const expiredEntries = yield* sql<{ id: number }>`
                SELECT id FROM app_vfs_entries
                WHERE tab_id = ${tabId} AND deleted IN (SELECT value FROM json_each(${expiredJson}))`;
              const expiredEntryIds = expiredEntries.map((r) => r.id);

              yield* sql`DELETE FROM app_vfs_entries
                WHERE tab_id = ${tabId} AND deleted IN (SELECT value FROM json_each(${expiredJson}))`;

              if (expiredEntryIds.length > 0) {
                const expiredIdsJson = JSON.stringify(expiredEntryIds);
                yield* sql`UPDATE app_vfs_revisions
                  SET content_id = NULL, replaced_id = NULL
                  WHERE tab_id = ${tabId} AND entry_id IN (SELECT value FROM json_each(${expiredIdsJson}))`;
              }

              yield* gcUnreferencedContents();
            });

          for (const op of ops) {
            switch (op.op) {
              case "mkdir": {
                const segments = yield* tryParsePath(op.path);
                if (segments.length === 0) {
                  if (op.parents) {
                    results.push(rootVfsEntry());
                    break;
                  }
                  return yield* Effect.fail(
                    new FileError("AlreadyExists", "/", "Root directory already exists."),
                  );
                }
                const parentId = yield* ensureFolderPath(
                  segments.slice(0, -1),
                  Boolean(op.parents),
                );
                const name = segments.at(-1)!;
                const targetPath = formatPath(segments);
                const [existing] = yield* findLiveChild(parentId, name);
                if (existing) {
                  if (op.parents && existing.folder === 1) {
                    results.push(rowToEntry(existing, targetPath));
                    break;
                  }
                  return yield* Effect.fail(
                    new FileError(
                      "AlreadyExists",
                      targetPath,
                      `Path already exists: "${targetPath}".`,
                    ),
                  );
                }
                yield* reserveLiveEntries(1, targetPath);
                const id = nextEntryId++;
                yield* sql`INSERT INTO app_vfs_entries(
                    tab_id, id, parent, name, folder, content_id, size, version, modified, deleted
                  ) VALUES (${tabId}, ${id}, ${parentId}, ${name}, 1, NULL, 0, 0, ${now}, NULL)`;
                yield* insertRevision({
                  entryId: id,
                  action: "create",
                  path: targetPath,
                  fromPath: null,
                  contentId: null,
                  replacedId: null,
                });
                const created: VfsEntry = {
                  id,
                  parent: parentId,
                  path: targetPath,
                  name,
                  folder: true,
                  size: 0,
                  version: 0,
                  modified: now,
                };
                emit({ kind: "created", entry: created });
                results.push(created);
                break;
              }
              case "write": {
                const bytes =
                  op.bytes instanceof Uint8Array
                    ? op.bytes
                    : new Uint8Array(op.bytes as ArrayBuffer);
                if (typeof op.ref === "object" && op.ref !== null && "id" in op.ref) {
                  const { row: existing, path: targetPath } = yield* resolve(sql, tabId, op.ref);
                  if (!existing || existing.folder === 1) {
                    return yield* Effect.fail(
                      new FileError(
                        "IsADirectory",
                        targetPath,
                        `Cannot write to directory: "${targetPath}".`,
                      ),
                    );
                  }
                  if (op.ifVersion === null) {
                    return yield* Effect.fail(
                      new FileError(
                        "VersionConflict",
                        targetPath,
                        `File already exists at "${targetPath}".`,
                      ),
                    );
                  }
                  if (typeof op.ifVersion === "number" && existing.version !== op.ifVersion) {
                    return yield* Effect.fail(
                      new FileError(
                        "VersionConflict",
                        targetPath,
                        `Version conflict for "${targetPath}": expected ${op.ifVersion}, found ${existing.version}.`,
                      ),
                    );
                  }
                  const contentId = yield* storeContent(bytes, targetPath, existing.content_id);
                  const nextVersion = existing.version + 1;
                  yield* sql`UPDATE app_vfs_entries
                    SET content_id = ${contentId}, size = ${bytes.byteLength}, version = ${nextVersion}, modified = ${now}
                    WHERE tab_id = ${tabId} AND id = ${existing.id}`;
                  yield* clearEntryRevisionContentLinks(existing.id);
                  yield* insertRevision({
                    entryId: existing.id,
                    action: "write",
                    path: targetPath,
                    fromPath: null,
                    contentId,
                    replacedId: existing.content_id,
                  });
                  yield* gcUnreferencedContents();
                  const updated: VfsEntry = {
                    id: existing.id,
                    parent: existing.parent,
                    path: targetPath,
                    name: existing.name,
                    folder: false,
                    size: bytes.byteLength,
                    version: nextVersion,
                    modified: now,
                  };
                  emit({ kind: "written", entry: updated });
                  results.push(updated);
                  break;
                }

                const rawPath = typeof op.ref === "string" ? op.ref : op.ref.path;
                const segments = yield* tryParsePath(rawPath);
                if (segments.length === 0) {
                  return yield* Effect.fail(
                    new FileError("IsADirectory", "/", "Cannot write to root directory."),
                  );
                }
                const targetPath = formatPath(segments);
                const parentId = yield* ensureFolderPath(
                  segments.slice(0, -1),
                  Boolean(op.parents),
                );
                const name = segments.at(-1)!;
                const [existing] = yield* findLiveChild(parentId, name);
                if (existing) {
                  if (existing.folder === 1) {
                    return yield* Effect.fail(
                      new FileError(
                        "IsADirectory",
                        targetPath,
                        `Cannot write to directory: "${targetPath}".`,
                      ),
                    );
                  }
                  if (op.ifVersion === null) {
                    return yield* Effect.fail(
                      new FileError(
                        "VersionConflict",
                        targetPath,
                        `File already exists at "${targetPath}".`,
                      ),
                    );
                  }
                  if (typeof op.ifVersion === "number" && existing.version !== op.ifVersion) {
                    return yield* Effect.fail(
                      new FileError(
                        "VersionConflict",
                        targetPath,
                        `Version conflict for "${targetPath}": expected ${op.ifVersion}, found ${existing.version}.`,
                      ),
                    );
                  }
                  const contentId = yield* storeContent(bytes, targetPath, existing.content_id);
                  const nextVersion = existing.version + 1;
                  yield* sql`UPDATE app_vfs_entries
                    SET content_id = ${contentId}, size = ${bytes.byteLength}, version = ${nextVersion}, modified = ${now}
                    WHERE tab_id = ${tabId} AND id = ${existing.id}`;
                  yield* clearEntryRevisionContentLinks(existing.id);
                  yield* insertRevision({
                    entryId: existing.id,
                    action: "write",
                    path: targetPath,
                    fromPath: null,
                    contentId,
                    replacedId: existing.content_id,
                  });
                  yield* gcUnreferencedContents();
                  const updated: VfsEntry = {
                    id: existing.id,
                    parent: existing.parent,
                    path: targetPath,
                    name: existing.name,
                    folder: false,
                    size: bytes.byteLength,
                    version: nextVersion,
                    modified: now,
                  };
                  emit({ kind: "written", entry: updated });
                  results.push(updated);
                } else {
                  if (typeof op.ifVersion === "number") {
                    return yield* Effect.fail(
                      new FileError(
                        "VersionConflict",
                        targetPath,
                        `Version conflict for "${targetPath}": expected ${op.ifVersion}, but file does not exist.`,
                      ),
                    );
                  }
                  yield* reserveLiveEntries(1, targetPath);
                  const contentId = yield* storeContent(bytes, targetPath);
                  const id = nextEntryId++;
                  yield* sql`INSERT INTO app_vfs_entries(
                      tab_id, id, parent, name, folder, content_id, size, version, modified, deleted
                    ) VALUES (${tabId}, ${id}, ${parentId}, ${name}, 0, ${contentId}, ${bytes.byteLength}, 1, ${now}, NULL)`;
                  yield* insertRevision({
                    entryId: id,
                    action: "create",
                    path: targetPath,
                    fromPath: null,
                    contentId,
                    replacedId: null,
                  });
                  const created: VfsEntry = {
                    id,
                    parent: parentId,
                    path: targetPath,
                    name,
                    folder: false,
                    size: bytes.byteLength,
                    version: 1,
                    modified: now,
                  };
                  emit({ kind: "created", entry: created });
                  results.push(created);
                }
                break;
              }
              case "rename": {
                const { row: entry, path: fromPath } = yield* resolve(sql, tabId, op.ref);
                if (!entry) {
                  return yield* Effect.fail(
                    new FileError("InvalidOperation", "/", "Cannot rename root directory."),
                  );
                }
                const nextName = yield* tryValidateSegment(op.name);
                if (entry.name === nextName) {
                  results.push(rowToEntry(entry, fromPath));
                  break;
                }
                const [clash] = yield* findLiveChild(entry.parent, nextName);
                const toPath = formatPath([...parsePath(fromPath).slice(0, -1), nextName]);
                if (clash) {
                  return yield* Effect.fail(
                    new FileError("AlreadyExists", toPath, `Path already exists: "${toPath}".`),
                  );
                }
                yield* sql`UPDATE app_vfs_entries
                  SET name = ${nextName}, modified = ${now}
                  WHERE tab_id = ${tabId} AND id = ${entry.id}`;
                yield* insertRevision({
                  entryId: entry.id,
                  action: "rename",
                  path: toPath,
                  fromPath,
                  contentId: entry.content_id,
                  replacedId: null,
                });
                const updated: VfsEntry = {
                  ...rowToEntry(entry, toPath),
                  name: nextName,
                  modified: now,
                };
                emit({ kind: "moved", entry: updated, fromPath });
                results.push(updated);
                break;
              }
              case "move": {
                const { row: entry, path: fromPath } = yield* resolve(sql, tabId, op.ref);
                if (!entry) {
                  return yield* Effect.fail(
                    new FileError("InvalidOperation", "/", "Cannot move root directory."),
                  );
                }
                const toSegments = yield* tryParsePath(op.to);
                if (toSegments.length === 0) {
                  return yield* Effect.fail(
                    new FileError("InvalidOperation", "/", "Cannot move onto root directory."),
                  );
                }
                const toPath = formatPath(toSegments);
                if (fromPath === toPath) {
                  results.push(rowToEntry(entry, fromPath));
                  break;
                }
                if (entry.folder === 1 && toPath.startsWith(`${fromPath}/`)) {
                  return yield* Effect.fail(
                    new FileError(
                      "InvalidOperation",
                      toPath,
                      `Cannot move folder "${fromPath}" into itself ("${toPath}").`,
                    ),
                  );
                }
                const destParent = yield* ensureFolderPath(
                  toSegments.slice(0, -1),
                  Boolean(op.parents),
                );
                const destName = toSegments.at(-1)!;
                const [existing] = yield* findLiveChild(destParent, destName);
                if (existing) {
                  if (!op.overwrite) {
                    return yield* Effect.fail(
                      new FileError("AlreadyExists", toPath, `Path already exists: "${toPath}".`),
                    );
                  }
                  if (existing.folder === 1) {
                    return yield* Effect.fail(
                      new FileError(
                        "IsADirectory",
                        toPath,
                        `Cannot overwrite directory: "${toPath}".`,
                      ),
                    );
                  }
                  if (entry.folder === 1) {
                    return yield* Effect.fail(
                      new FileError(
                        "NotADirectory",
                        toPath,
                        `Cannot overwrite file "${toPath}" with directory "${fromPath}".`,
                      ),
                    );
                  }
                  yield* sql`DELETE FROM app_vfs_entries WHERE tab_id = ${tabId} AND id = ${existing.id}`;
                  liveEntryCount -= 1;
                  yield* clearEntryRevisionContentLinks(existing.id);
                  emit({ kind: "deleted", id: existing.id, path: toPath, folder: false });
                  yield* sql`UPDATE app_vfs_entries
                    SET parent = ${destParent}, name = ${destName}, modified = ${now}
                    WHERE tab_id = ${tabId} AND id = ${entry.id}`;
                  yield* insertRevision({
                    entryId: entry.id,
                    action: "replace",
                    path: toPath,
                    fromPath,
                    contentId: entry.content_id,
                    replacedId: existing.content_id,
                  });
                  yield* gcUnreferencedContents();
                  const updated: VfsEntry = {
                    ...rowToEntry(entry, toPath),
                    parent: destParent,
                    name: destName,
                    modified: now,
                  };
                  emit({ kind: "moved", entry: updated, fromPath });
                  results.push(updated);
                } else {
                  yield* sql`UPDATE app_vfs_entries
                    SET parent = ${destParent}, name = ${destName}, modified = ${now}
                    WHERE tab_id = ${tabId} AND id = ${entry.id}`;
                  yield* insertRevision({
                    entryId: entry.id,
                    action: "move",
                    path: toPath,
                    fromPath,
                    contentId: entry.content_id,
                    replacedId: null,
                  });
                  const updated: VfsEntry = {
                    ...rowToEntry(entry, toPath),
                    parent: destParent,
                    name: destName,
                    modified: now,
                  };
                  emit({ kind: "moved", entry: updated, fromPath });
                  results.push(updated);
                }
                break;
              }
              case "copy": {
                const { row: source, path: fromPath } = yield* resolve(sql, tabId, op.ref);
                if (!source) {
                  return yield* Effect.fail(
                    new FileError("InvalidOperation", "/", "Cannot copy root directory."),
                  );
                }
                const toSegments = yield* tryParsePath(op.to);
                if (toSegments.length === 0) {
                  return yield* Effect.fail(
                    new FileError("InvalidOperation", "/", "Cannot copy onto root directory."),
                  );
                }
                const toPath = formatPath(toSegments);
                if (
                  source.folder === 1 &&
                  (toPath === fromPath || toPath.startsWith(`${fromPath}/`))
                ) {
                  return yield* Effect.fail(
                    new FileError(
                      "InvalidOperation",
                      toPath,
                      `Cannot copy folder "${fromPath}" into itself ("${toPath}").`,
                    ),
                  );
                }
                const destParent = yield* ensureFolderPath(
                  toSegments.slice(0, -1),
                  Boolean(op.parents),
                );
                const destName = toSegments.at(-1)!;
                const [existing] = yield* findLiveChild(destParent, destName);
                if (existing) {
                  if (!op.overwrite) {
                    return yield* Effect.fail(
                      new FileError("AlreadyExists", toPath, `Path already exists: "${toPath}".`),
                    );
                  }
                  if (existing.folder === 1) {
                    return yield* Effect.fail(
                      new FileError(
                        "IsADirectory",
                        toPath,
                        `Cannot overwrite directory: "${toPath}".`,
                      ),
                    );
                  }
                  if (source.folder === 1) {
                    return yield* Effect.fail(
                      new FileError(
                        "NotADirectory",
                        toPath,
                        `Cannot overwrite file "${toPath}" with directory "${fromPath}".`,
                      ),
                    );
                  }
                  const nextVersion = existing.version + 1;
                  yield* sql`UPDATE app_vfs_entries
                    SET content_id = ${source.content_id}, size = ${source.size}, version = ${nextVersion}, modified = ${now}
                    WHERE tab_id = ${tabId} AND id = ${existing.id}`;
                  yield* clearEntryRevisionContentLinks(existing.id);
                  yield* insertRevision({
                    entryId: existing.id,
                    action: "replace",
                    path: toPath,
                    fromPath,
                    contentId: source.content_id,
                    replacedId: existing.content_id,
                  });
                  yield* gcUnreferencedContents();
                  const updated: VfsEntry = {
                    ...rowToEntry(existing, toPath),
                    size: source.size,
                    version: nextVersion,
                    modified: now,
                  };
                  emit({ kind: "written", entry: updated });
                  results.push(updated);
                } else {
                  const copied = yield* copyTree(source, destParent, destName, fromPath, toPath);
                  results.push(copied);
                }
                break;
              }
              case "remove": {
                const { row: target, path: targetPath } = yield* resolve(sql, tabId, op.ref);
                if (!target) {
                  return yield* Effect.fail(
                    new FileError("InvalidOperation", "/", "Cannot remove root directory."),
                  );
                }
                if (op.ifVersion !== undefined && target.version !== op.ifVersion) {
                  return yield* Effect.fail(
                    new FileError(
                      "VersionConflict",
                      targetPath,
                      `Version conflict for "${targetPath}": expected ${op.ifVersion}, found ${target.version}.`,
                    ),
                  );
                }
                const descendants: { row: EntryRow; path: string }[] = [];
                if (target.folder === 1) {
                  const allLive = yield* sql<EntryRow>`
                    SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                    FROM app_vfs_entries
                    WHERE tab_id = ${tabId} AND deleted IS NULL`;
                  collectDescendantsBottomUp(allLive, target.id, targetPath, descendants);
                  if (descendants.length > 0 && !op.recursive) {
                    return yield* Effect.fail(
                      new FileError(
                        "DirectoryNotEmpty",
                        targetPath,
                        `Directory is not empty: "${targetPath}". Pass recursive: true to remove it.`,
                      ),
                    );
                  }
                }
                const delRevId = yield* insertRevision({
                  entryId: target.id,
                  action: "delete",
                  path: targetPath,
                  fromPath: null,
                  contentId: target.content_id,
                  replacedId: null,
                });
                const idsToMark = [...descendants.map((d) => d.row.id), target.id];
                const idsToMarkJson = JSON.stringify(idsToMark);
                yield* sql`UPDATE app_vfs_entries
                  SET deleted = ${delRevId}
                  WHERE tab_id = ${tabId} AND id IN (SELECT value FROM json_each(${idsToMarkJson}))`;
                liveEntryCount -= idsToMark.length;
                for (const item of descendants) {
                  emit({
                    kind: "deleted",
                    id: item.row.id,
                    path: item.path,
                    folder: item.row.folder === 1,
                  });
                }
                emit({
                  kind: "deleted",
                  id: target.id,
                  path: targetPath,
                  folder: target.folder === 1,
                });
                yield* pruneDeletes();
                deletesChanged = true;
                results.push(null);
                break;
              }
              case "restore": {
                if (author !== "person") {
                  return yield* Effect.fail(
                    new FileError(
                      "InvalidOperation",
                      "/",
                      "Only a person can restore deleted files.",
                    ),
                  );
                }
                const [target] = yield* sql<EntryRow>`
                  SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                  FROM app_vfs_entries
                  WHERE tab_id = ${tabId} AND id = ${op.id} AND deleted IS NOT NULL`;
                if (!target || target.deleted === null) {
                  return yield* Effect.fail(
                    new FileError(
                      "NotFound",
                      `#${op.id}`,
                      `Deleted entry #${op.id} was not found.`,
                    ),
                  );
                }
                const delRevId = target.deleted;
                let parentPathStr = "/";
                if (target.parent !== null) {
                  const [parentRow] = yield* sql<EntryRow>`
                    SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                    FROM app_vfs_entries
                    WHERE tab_id = ${tabId} AND id = ${target.parent} AND deleted IS NULL`;
                  if (!parentRow) {
                    return yield* Effect.fail(
                      new FileError(
                        "NotFound",
                        target.name,
                        `Cannot restore "${target.name}" because its parent directory no longer exists.`,
                      ),
                    );
                  }
                  if (parentRow.folder !== 1) {
                    return yield* Effect.fail(
                      new FileError(
                        "NotADirectory",
                        target.name,
                        `Cannot restore "${target.name}" into a non-directory parent.`,
                      ),
                    );
                  }
                  parentPathStr = yield* pathForRow(sql, tabId, parentRow);
                }
                const restoredPath =
                  parentPathStr === "/" ? `/${target.name}` : `${parentPathStr}/${target.name}`;
                const [clash] = yield* findLiveChild(target.parent, target.name);
                if (clash) {
                  return yield* Effect.fail(
                    new FileError(
                      "AlreadyExists",
                      restoredPath,
                      `Cannot restore "${restoredPath}" because an entry already exists there.`,
                    ),
                  );
                }
                const groupRows = yield* sql<EntryRow>`
                  SELECT id, parent, name, folder, content_id, size, version, modified, deleted
                  FROM app_vfs_entries
                  WHERE tab_id = ${tabId} AND deleted = ${delRevId}`;
                yield* reserveLiveEntries(groupRows.length, restoredPath);
                yield* sql`UPDATE app_vfs_entries
                  SET deleted = NULL, modified = ${now}
                  WHERE tab_id = ${tabId} AND deleted = ${delRevId}`;
                yield* insertRevision({
                  entryId: target.id,
                  action: "restore",
                  path: restoredPath,
                  fromPath: null,
                  contentId: target.content_id,
                  replacedId: null,
                });
                const updatedGroup = groupRows.map((row) => ({
                  ...row,
                  deleted: null,
                  modified: now,
                }));
                const rootRestored = rowToEntry(
                  { ...target, deleted: null, modified: now },
                  restoredPath,
                );
                emit({ kind: "created", entry: rootRestored });
                if (target.folder === 1) {
                  for (const child of walkFromRows(updatedGroup, target.id, restoredPath)) {
                    emit({ kind: "created", entry: child });
                  }
                }
                deletesChanged = true;
                results.push(rootRestored);
                break;
              }
            }
          }

          yield* sql`UPDATE app_vfs_state
            SET next_entry_id = ${nextEntryId},
                next_content_id = ${nextContentId},
                next_revision_id = ${nextRevisionId},
                seq = ${seq}
            WHERE tab_id = ${tabId}`;

          return { seq, results, changes, deletesChanged };
        }),
      ),
    );

    if (applied.changes.length > 0) {
      const tabListeners = this.changeListeners.get(tabId);
      for (const event of applied.changes) {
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
    if (applied.deletesChanged) {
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

    return applied;
  }
}

function rowToEntry(row: EntryRow, path: string): VfsEntry {
  return {
    id: row.id,
    parent: row.parent,
    path,
    name: row.name,
    folder: row.folder === 1,
    size: row.size,
    version: row.version,
    modified: row.modified,
  };
}

function pathForRow(
  sql: SqliteClient.SqliteClient,
  tabId: string,
  row: EntryRow,
): Effect.Effect<string, never> {
  return Effect.gen(function* () {
    const names = [row.name];
    let parentId = row.parent;
    while (parentId !== null) {
      const [parent] = yield* sql<{ parent: number | null; name: string }>`
        SELECT parent, name FROM app_vfs_entries WHERE tab_id = ${tabId} AND id = ${parentId}`;
      if (!parent) break;
      names.push(parent.name);
      parentId = parent.parent;
    }
    names.reverse();
    return formatPath(names);
  }).pipe(Effect.orDie);
}

function walkFromRows(
  rows: readonly EntryRow[],
  rootParentId: number | null,
  rootPath: string,
): VfsEntry[] {
  const byParent = new Map<number | null, EntryRow[]>();
  for (const row of rows) {
    let list = byParent.get(row.parent);
    if (!list) {
      list = [];
      byParent.set(row.parent, list);
    }
    list.push(row);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) =>
      compareVfsEntries(
        { folder: a.folder === 1, name: a.name },
        { folder: b.folder === 1, name: b.name },
      ),
    );
  }
  const out: VfsEntry[] = [];
  const visit = (parentId: number | null, basePath: string) => {
    const children = byParent.get(parentId);
    if (!children) return;
    const prefix = basePath === "/" ? "" : basePath;
    for (const child of children) {
      const childPath = `${prefix}/${child.name}`;
      out.push(rowToEntry(child, childPath));
      if (child.folder === 1) visit(child.id, childPath);
    }
  };
  visit(rootParentId, rootPath);
  return out;
}

function collectDescendantsBottomUp(
  rows: readonly EntryRow[],
  rootId: number,
  rootPath: string,
  out: { row: EntryRow; path: string }[],
): void {
  const byParent = new Map<number | null, EntryRow[]>();
  for (const row of rows) {
    let list = byParent.get(row.parent);
    if (!list) {
      list = [];
      byParent.set(row.parent, list);
    }
    list.push(row);
  }
  const visit = (parentId: number, basePath: string) => {
    const children = byParent.get(parentId);
    if (!children) return;
    children.sort((a, b) =>
      compareVfsEntries(
        { folder: a.folder === 1, name: a.name },
        { folder: b.folder === 1, name: b.name },
      ),
    );
    for (const child of children) {
      const childPath = `${basePath}/${child.name}`;
      if (child.folder === 1) visit(child.id, childPath);
      out.push({ row: child, path: childPath });
    }
  };
  visit(rootId, rootPath);
}

function concatChunks(chunks: readonly Uint8Array[], totalSize: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.byteLength === totalSize) {
    return new Uint8Array(chunks[0]!);
  }
  const out = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
