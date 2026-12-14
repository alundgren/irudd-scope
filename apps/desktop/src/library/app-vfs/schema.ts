import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import {
  FileError,
  MAX_APP_BYTES,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  RECENT_DELETES,
  formatPath,
  parsePath,
  validateSegment,
} from "../../capabilities/vfs/paths.ts";
import {
  compareVfsEntries,
  type VfsAction,
  type VfsEntry,
  type VfsLimits,
  type VfsRef,
  type VfsRevision,
} from "../../capabilities/vfs/types.ts";
import { gcUnreferencedContentsInTx } from "./chunks.ts";

export const APP_VFS_SCHEMA_VERSION = 23;
export const APP_VFS_VOLUME_SCHEMA_VERSION = 26;

export const LIVE_VOLUME_ID = "live";
export const STAGING_VOLUME_ID = "staging";

export function checkpointVolumeId(checkpointId: number): string {
  return `checkpoint:${checkpointId}`;
}

export function migrateVolumeId(runId: string): string {
  return `migrate:${runId}`;
}

export function smokeVolumeId(runId: string): string {
  return `smoke:${runId}`;
}

export function isReadOnlyVolume(volumeId: string): boolean {
  return volumeId.startsWith("checkpoint:");
}

export const DEFAULT_VFS_LIMITS: VfsLimits = {
  maxFileBytes: MAX_FILE_BYTES,
  maxAppBytes: MAX_APP_BYTES,
  keepRecentDeletes: RECENT_DELETES,
  maxEntries: MAX_ENTRIES,
};

export type Sql = SqliteClient.SqliteClient;

export type VfsDatabase = {
  sql: Sql;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

export type EntryRow = {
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

export type LiveEntryRow = Omit<EntryRow, "deleted">;

export type RevisionRow = {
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

export type StateRow = {
  next_content_id: number;
  next_revision_id: number;
};

export type VolumeRow = {
  tab_id: string;
  volume_id: string;
  next_entry_id: number;
  seq: number;
  metadata: string | null;
  created_at: number;
  updated_at: number;
};

export function tryParsePath(raw: string): Effect.Effect<string[], FileError> {
  return Effect.try({
    try: () => parsePath(raw),
    catch: (error) =>
      error instanceof FileError
        ? error
        : new FileError("InvalidPath", String(raw), "Invalid path."),
  });
}

export function tryValidateSegment(segment: string): Effect.Effect<string, FileError> {
  return Effect.try({
    try: () => validateSegment(segment, segment),
    catch: (error) =>
      error instanceof FileError
        ? error
        : new FileError("InvalidPath", String(segment), "Invalid name."),
  });
}

export function mapRevision(row: RevisionRow): VfsRevision {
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

export function rowToEntry(row: LiveEntryRow, path: string): VfsEntry {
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

export function pathForRow(
  sql: Sql,
  tabId: string,
  volumeId: string,
  row: LiveEntryRow,
): Effect.Effect<string, never> {
  return Effect.gen(function* () {
    const names = [row.name];
    let parentId = row.parent;
    while (parentId !== null) {
      const [parent] = yield* sql<{ parent: number | null; name: string }>`
        SELECT parent, name
        FROM app_vfs_entries
        WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND id = ${parentId}`;
      if (!parent) break;
      names.push(parent.name);
      parentId = parent.parent;
    }
    names.reverse();
    return formatPath(names);
  }).pipe(Effect.orDie);
}

export function buildEntryPaths(rows: readonly LiveEntryRow[]): Map<number, string> {
  const byId = new Map<number, LiveEntryRow>();
  for (const row of rows) byId.set(row.id, row);
  const paths = new Map<number, string>();
  const resolvePath = (row: LiveEntryRow): string => {
    const cached = paths.get(row.id);
    if (cached) return cached;
    if (row.parent === null) {
      const p = `/${row.name}`;
      paths.set(row.id, p);
      return p;
    }
    const parentRow = byId.get(row.parent);
    const p = parentRow ? `${resolvePath(parentRow)}/${row.name}` : `/${row.name}`;
    paths.set(row.id, p);
    return p;
  };
  for (const row of rows) resolvePath(row);
  return paths;
}

export function walkFromRows(
  rows: readonly LiveEntryRow[],
  rootParentId: number | null,
  rootPath: string,
): VfsEntry[] {
  const byParent = new Map<number | null, LiveEntryRow[]>();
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

export function collectDescendantsBottomUp(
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

export function resolveLiveRowInTx(sql: Sql, tabId: string, volumeId: string, ref: VfsRef) {
  return Effect.gen(function* () {
    if (typeof ref === "object" && ref !== null && "id" in ref) {
      if (ref.id === 0) return { row: null, path: "/" };
      const [row] = yield* sql<EntryRow>`
        SELECT id, parent, name, folder, content_id, size, version, modified, deleted
        FROM app_vfs_entries
        WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND id = ${ref.id} AND deleted IS NULL`;
      if (!row) {
        return yield* Effect.fail(
          new FileError("NotFound", `#${ref.id}`, `Entry #${ref.id} was not found.`),
        );
      }
      const path = yield* pathForRow(sql, tabId, volumeId, row);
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
              WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND parent IS NULL AND name = ${seg} AND deleted IS NULL`
          : yield* sql<EntryRow>`
              SELECT id, parent, name, folder, content_id, size, version, modified, deleted
              FROM app_vfs_entries
              WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND parent = ${parentId} AND name = ${seg} AND deleted IS NULL`;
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

function createVfsEntryIndexesInTx(sql: Sql) {
  return Effect.gen(function* () {
    yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS app_vfs_entries_live_name_idx
      ON app_vfs_entries(tab_id, volume_id, coalesce(parent, -1), name)
      WHERE deleted IS NULL`;
    yield* sql`CREATE INDEX IF NOT EXISTS app_vfs_entries_deleted_idx
      ON app_vfs_entries(tab_id, volume_id, deleted)`;
    yield* sql`CREATE INDEX IF NOT EXISTS app_vfs_entries_content_idx
      ON app_vfs_entries(tab_id, content_id)
      WHERE content_id IS NOT NULL`;
  });
}

export function createAppVfsTables(sql: Sql) {
  return sql.withTransaction(
    Effect.gen(function* () {
      const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      const existing = yield* sql<{
        name: string;
      }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_vfs_entries'`;
      if (existing.length > 0) {
        // Existing pre-v26 tables are upgraded by migrateAppVfsToVolumes() after v24/v25 steps.
        if (user_version < APP_VFS_SCHEMA_VERSION) {
          yield* sql`PRAGMA user_version = ${sql.literal(String(APP_VFS_SCHEMA_VERSION))}`;
        }
        return;
      }

      yield* sql`CREATE TABLE IF NOT EXISTS app_vfs_state (
        tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE,
        next_content_id INTEGER NOT NULL DEFAULT 1 CHECK (next_content_id >= 1),
        next_revision_id INTEGER NOT NULL DEFAULT 1 CHECK (next_revision_id >= 1)
      ) STRICT`;

      yield* sql`CREATE TABLE IF NOT EXISTS app_vfs_volumes (
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        volume_id TEXT NOT NULL,
        next_entry_id INTEGER NOT NULL DEFAULT 1 CHECK (next_entry_id >= 1),
        seq INTEGER NOT NULL DEFAULT 0 CHECK (seq >= 0),
        metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tab_id, volume_id)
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
        volume_id TEXT NOT NULL,
        id INTEGER NOT NULL CHECK (id >= 1),
        parent INTEGER,
        name TEXT NOT NULL,
        folder INTEGER NOT NULL CHECK (folder IN (0, 1)),
        content_id INTEGER,
        size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
        version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
        modified INTEGER NOT NULL,
        deleted INTEGER,
        PRIMARY KEY (tab_id, volume_id, id),
        FOREIGN KEY (tab_id, volume_id) REFERENCES app_vfs_volumes(tab_id, volume_id) ON DELETE CASCADE,
        FOREIGN KEY (tab_id, volume_id, parent) REFERENCES app_vfs_entries(tab_id, volume_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        FOREIGN KEY (tab_id, content_id) REFERENCES app_vfs_contents(tab_id, id) ON DELETE CASCADE
      ) STRICT`;

      yield* createVfsEntryIndexesInTx(sql);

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

/**
 * Deletes any leftover ephemeral `migrate:*` or `smoke:*` volumes (for example after a crash)
 * and immediately garbage-collects any unreferenced content chunks for those tabs.
 */
export function cleanupOrphanVolumesInTx(sql: Sql) {
  return Effect.gen(function* () {
    const affectedTabs = yield* sql<{ tab_id: string }>`
      SELECT DISTINCT tab_id
      FROM app_vfs_volumes
      WHERE volume_id LIKE 'migrate:%' OR volume_id LIKE 'smoke:%'`;
    if (affectedTabs.length === 0) return;
    yield* sql`DELETE FROM app_vfs_volumes
      WHERE volume_id LIKE 'migrate:%' OR volume_id LIKE 'smoke:%'`;
    for (const row of affectedTabs) {
      yield* gcUnreferencedContentsInTx(sql, row.tab_id);
    }
  });
}

/**
 * Schema 26 migration: upgrades `app_vfs_*` to volume-keyed storage (`app_vfs_volumes` +
 * `(tab_id, volume_id, id)` entries), migrates existing `app_checkpoint_entries` into
 * `checkpoint:<id>` volumes, drops `app_checkpoint_entries`, and cleans up orphaned
 * ephemeral `migrate:*` / `smoke:*` volumes on startup.
 */
export async function migrateAppVfsToVolumes(database: VfsDatabase): Promise<void> {
  const { sql, run } = database;
  const [{ user_version }] = await run(sql<{ user_version: number }>`PRAGMA user_version`);
  const entryCols = await run(sql<{ name: string }>`PRAGMA table_info(app_vfs_entries)`);
  const stateCols = await run(sql<{ name: string }>`PRAGMA table_info(app_vfs_state)`);
  const tables = await run(
    sql<{ name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('app_vfs_volumes', 'app_checkpoint_entries', 'app_checkpoints')`,
  );
  const tableNames = new Set(tables.map((t) => t.name));

  const hasVolumeId = entryCols.some((c) => c.name === "volume_id");
  const hasOldStateColumns = stateCols.some((c) => c.name === "next_entry_id" || c.name === "seq");
  const hasVolumesTable = tableNames.has("app_vfs_volumes");
  const hasCheckpointEntries = tableNames.has("app_checkpoint_entries");
  const hasCheckpointsTable = tableNames.has("app_checkpoints");
  const needsRebuild =
    !hasVolumeId || hasOldStateColumns || !hasVolumesTable || hasCheckpointEntries;

  if (!needsRebuild) {
    await run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* createVfsEntryIndexesInTx(sql);
          if (user_version < APP_VFS_VOLUME_SCHEMA_VERSION) {
            yield* sql`PRAGMA user_version = ${sql.literal(String(APP_VFS_VOLUME_SCHEMA_VERSION))}`;
          }
          yield* cleanupOrphanVolumesInTx(sql);
        }),
      ),
    );
    return;
  }

  const now = Date.now();
  // SQLite requires disabling foreign_keys outside the transaction before dropping/renaming
  // tables referenced by child foreign keys.
  await run(sql`PRAGMA foreign_keys = OFF`);
  const [fkOff] = await run(sql<{ foreign_keys: number }>`PRAGMA foreign_keys`);
  if (fkOff?.foreign_keys !== 0) {
    await run(sql`PRAGMA foreign_keys = ON`);
    throw new Error("Failed to disable SQLite foreign_keys before schema 26 migration.");
  }

  try {
    await run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE IF NOT EXISTS app_vfs_volumes (
            tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
            volume_id TEXT NOT NULL,
            next_entry_id INTEGER NOT NULL DEFAULT 1 CHECK (next_entry_id >= 1),
            seq INTEGER NOT NULL DEFAULT 0 CHECK (seq >= 0),
            metadata TEXT CHECK (metadata IS NULL OR json_valid(metadata)),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (tab_id, volume_id)
          ) STRICT`;

          if (hasOldStateColumns) {
            yield* sql`INSERT OR IGNORE INTO app_vfs_volumes(
                tab_id, volume_id, next_entry_id, seq, metadata, created_at, updated_at
              )
              SELECT tab_id, ${LIVE_VOLUME_ID}, next_entry_id, seq, NULL, ${now}, ${now}
              FROM app_vfs_state`;

            yield* sql`DROP TABLE IF EXISTS app_vfs_state_next`;
            yield* sql`CREATE TABLE app_vfs_state_next (
              tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE,
              next_content_id INTEGER NOT NULL DEFAULT 1 CHECK (next_content_id >= 1),
              next_revision_id INTEGER NOT NULL DEFAULT 1 CHECK (next_revision_id >= 1)
            ) STRICT`;
            yield* sql`INSERT INTO app_vfs_state_next(tab_id, next_content_id, next_revision_id)
              SELECT tab_id, next_content_id, next_revision_id FROM app_vfs_state`;
            yield* sql`DROP TABLE app_vfs_state`;
            yield* sql`ALTER TABLE app_vfs_state_next RENAME TO app_vfs_state`;
          }

          if (!hasVolumeId) {
            yield* sql`INSERT OR IGNORE INTO app_vfs_volumes(
                tab_id, volume_id, next_entry_id, seq, metadata, created_at, updated_at
              )
              SELECT tab_id, ${LIVE_VOLUME_ID}, coalesce(max(id), 0) + 1, 0, NULL, ${now}, ${now}
              FROM app_vfs_entries
              GROUP BY tab_id`;

            yield* sql`DROP TABLE IF EXISTS app_vfs_entries_next`;
            yield* sql`CREATE TABLE app_vfs_entries_next (
              tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
              volume_id TEXT NOT NULL,
              id INTEGER NOT NULL CHECK (id >= 1),
              parent INTEGER,
              name TEXT NOT NULL,
              folder INTEGER NOT NULL CHECK (folder IN (0, 1)),
              content_id INTEGER,
              size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
              version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
              modified INTEGER NOT NULL,
              deleted INTEGER,
              PRIMARY KEY (tab_id, volume_id, id),
              FOREIGN KEY (tab_id, volume_id) REFERENCES app_vfs_volumes(tab_id, volume_id) ON DELETE CASCADE,
              FOREIGN KEY (tab_id, volume_id, parent) REFERENCES app_vfs_entries_next(tab_id, volume_id, id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
              FOREIGN KEY (tab_id, content_id) REFERENCES app_vfs_contents(tab_id, id) ON DELETE CASCADE
            ) STRICT`;
            yield* sql`INSERT INTO app_vfs_entries_next(
                tab_id, volume_id, id, parent, name, folder, content_id, size, version, modified, deleted
              )
              SELECT
                tab_id, ${LIVE_VOLUME_ID}, id, parent, name, folder, content_id, size, version, modified, deleted
              FROM app_vfs_entries`;
            yield* sql`DROP TABLE app_vfs_entries`;
            yield* sql`ALTER TABLE app_vfs_entries_next RENAME TO app_vfs_entries`;
          }

          yield* createVfsEntryIndexesInTx(sql);

          if (hasCheckpointEntries) {
            if (hasCheckpointsTable) {
              yield* sql`INSERT OR IGNORE INTO app_vfs_volumes(
                  tab_id, volume_id, next_entry_id, seq, metadata, created_at, updated_at
                )
                SELECT
                  c.tab_id,
                  'checkpoint:' || c.id,
                  coalesce((SELECT max(ce.entry_id) + 1 FROM app_checkpoint_entries ce WHERE ce.checkpoint_id = c.id), 1),
                  0,
                  NULL,
                  c.created_at,
                  c.created_at
                FROM app_checkpoints c`;

              yield* sql`INSERT OR IGNORE INTO app_vfs_entries(
                  tab_id, volume_id, id, parent, name, folder, content_id, size, version, modified, deleted
                )
                SELECT
                  ce.tab_id,
                  'checkpoint:' || ce.checkpoint_id,
                  ce.entry_id,
                  ce.parent,
                  ce.name,
                  ce.folder,
                  ce.content_id,
                  ce.size,
                  ce.version,
                  ce.modified,
                  NULL
                FROM app_checkpoint_entries ce
                JOIN app_checkpoints c ON c.id = ce.checkpoint_id AND c.tab_id = ce.tab_id`;
            }
            yield* sql`DROP TABLE app_checkpoint_entries`;
          }

          const violations = yield* sql<{ table: string; rowid: number; parent: string }>`
            PRAGMA foreign_key_check`;
          if (violations.length > 0) {
            return yield* Effect.fail(
              new Error(
                `Foreign key check failed after VFS volume migration (${violations.length} violation(s)).`,
              ),
            );
          }

          yield* sql`PRAGMA user_version = ${sql.literal(String(APP_VFS_VOLUME_SCHEMA_VERSION))}`;
        }),
      ),
    );
  } finally {
    await run(sql`PRAGMA foreign_keys = ON`);
  }

  const [fkOn] = await run(sql<{ foreign_keys: number }>`PRAGMA foreign_keys`);
  if (fkOn?.foreign_keys !== 1) {
    throw new Error("Failed to restore SQLite foreign_keys after schema 26 migration.");
  }
  const postViolations = await run(
    sql<{ table: string; rowid: number; parent: string }>`PRAGMA foreign_key_check`,
  );
  if (postViolations.length > 0) {
    throw new Error(
      `Foreign key check failed after schema 26 migration (${postViolations.length} violation(s)).`,
    );
  }

  await run(sql.withTransaction(cleanupOrphanVolumesInTx(sql)));
}
