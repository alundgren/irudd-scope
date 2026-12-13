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

export const APP_VFS_SCHEMA_VERSION = 23;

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
  next_entry_id: number;
  next_content_id: number;
  next_revision_id: number;
  seq: number;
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
  row: LiveEntryRow,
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

export function resolveLiveRowInTx(sql: Sql, tabId: string, ref: VfsRef) {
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

export function createAppVfsTables(sql: Sql) {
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
