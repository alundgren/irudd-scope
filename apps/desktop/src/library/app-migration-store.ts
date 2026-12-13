import { createHash, randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import type {
  AppCheckpointSummary,
  RestoreCheckpointResult,
  RevertMatchedCodeResult,
} from "../capabilities/migrations/contract.ts";
import { MAX_APP_CHECKPOINTS_PER_TAB } from "../capabilities/migrations/contract.ts";
import type { MemoryVfsSerializedEntry } from "../capabilities/vfs/memory.ts";
import {
  CHUNK_BYTES,
  FileError,
  MAX_APP_BYTES,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  formatPath,
  parsePath,
} from "../capabilities/vfs/paths.ts";
import { applyOps } from "../canvas-records/changes.ts";
import type { CanvasOp, CanvasWritten, CardContent } from "../canvas-records/contract.ts";
import { prototypeParts } from "../prototype/assemble.ts";
import {
  DEFAULT_DATA_VERSION,
  checkAppApiCompatibility,
  checkPrototypeContent,
  validatePrototypeRecord,
} from "../prototype/contract.ts";
import type { AppVfsStore } from "./app-vfs-store.ts";

export const APP_MIGRATIONS_SCHEMA_VERSION = 24;

type Sql = SqliteClient.SqliteClient;
type Database = {
  sql: Sql;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

type CheckpointSummaryRow = {
  id: number;
  tab_id: string;
  label: string;
  code_version: number;
  data_version: number;
  vfs_snapshot: string;
  created_at: number;
};

type CheckpointRow = CheckpointSummaryRow & {
  code_content: string;
};

type CheckpointEntryRow = {
  checkpoint_id: number;
  tab_id: string;
  entry_id: number;
  parent: number | null;
  name: string;
  path: string;
  folder: number;
  content_id: number | null;
  size: number;
  version: number;
  modified: number;
};

type VfsEntryRow = {
  id: number;
  parent: number | null;
  name: string;
  folder: number;
  content_id: number | null;
  size: number;
  version: number;
  modified: number;
};

type VfsStateRow = {
  next_entry_id: number;
  next_content_id: number;
  next_revision_id: number;
  seq: number;
};

type DataStateRow = {
  data_version: number;
  last_matched_code_version: number | null;
  last_matched_code_content: string | null;
  updated_at: number;
};

function mapCheckpointSummary(row: CheckpointSummaryRow): AppCheckpointSummary {
  let fileCount = 0;
  let totalBytes = 0;
  try {
    const parsed = JSON.parse(row.vfs_snapshot) as { fileCount?: number; totalBytes?: number };
    if (typeof parsed.fileCount === "number") fileCount = parsed.fileCount;
    if (typeof parsed.totalBytes === "number") totalBytes = parsed.totalBytes;
  } catch {
    // Keep zero fallback.
  }
  return {
    id: row.id,
    tabId: row.tab_id,
    label: row.label,
    codeVersion: row.code_version,
    dataVersion: row.data_version,
    fileCount,
    totalBytes,
    createdAt: row.created_at,
  };
}

function buildEntryPaths(rows: readonly VfsEntryRow[]): Map<number, string> {
  const byId = new Map<number, VfsEntryRow>();
  for (const row of rows) byId.set(row.id, row);
  const paths = new Map<number, string>();
  const resolvePath = (row: VfsEntryRow): string => {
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

function concatChunks(chunks: readonly Uint8Array[], totalSize: number): Uint8Array {
  const out = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function gcUnreferencedContentsSql(sql: Sql, tabId: string) {
  return sql`DELETE FROM app_vfs_contents
    WHERE tab_id = ${tabId}
      AND NOT EXISTS (
        SELECT 1 FROM app_vfs_entries e
        WHERE e.tab_id = app_vfs_contents.tab_id AND e.content_id = app_vfs_contents.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM app_checkpoint_entries ce
        WHERE ce.tab_id = app_vfs_contents.tab_id AND ce.content_id = app_vfs_contents.id
      )`;
}

function computeContentDiffOps(current: CardContent, target: CardContent): CanvasOp[] {
  const ops: CanvasOp[] = [];
  for (const id of Object.keys(current)) {
    if (!(id in target)) ops.push({ op: "del", id });
  }
  for (const [id, value] of Object.entries(target)) {
    if (!(id in current) || JSON.stringify(current[id]) !== JSON.stringify(value)) {
      ops.push({ op: "put", id, value: value as never });
    }
  }
  return ops;
}

function ensureCanvasIdsOwnedByCard(sql: Sql, tabId: string, cardId: string, content: CardContent) {
  return Effect.gen(function* () {
    for (const id of Object.keys(content)) {
      const [existing] = yield* sql<{ tab_id: string }>`
        SELECT tab_id FROM canvas_ids WHERE id = ${id}`;
      if (existing && existing.tab_id !== tabId) {
        return yield* Effect.fail(new Error(`Record ID "${id}" belongs to another tab.`));
      }
      yield* sql`INSERT INTO canvas_ids(id, tab_id, scope)
        VALUES (${id}, ${tabId}, ${cardId})
        ON CONFLICT(id) DO UPDATE SET scope = ${cardId}
        WHERE canvas_ids.tab_id = ${tabId}`;
    }
  });
}

function findPriorMatchingCode(
  sql: Sql,
  tabId: string,
  cardId: string,
  currentVersion: number,
  currentContent: CardContent,
  targetDataVersion: number,
  stateRow: DataStateRow | undefined,
) {
  return Effect.gen(function* () {
    if (prototypeParts(currentContent).meta.dataVersion === targetDataVersion) {
      return { codeVersion: currentVersion, codeContent: currentContent };
    }
    const historyRows = yield* sql<{
      seq: number;
      inverse: string;
    }>`SELECT seq, inverse FROM canvas_history WHERE tab_id = ${tabId} AND scope = ${cardId} ORDER BY seq DESC`;
    let walked = currentContent;
    for (const row of historyRows) {
      try {
        const inverseOps = JSON.parse(row.inverse) as CanvasOp[];
        walked = applyOps(walked, inverseOps).content;
        if (prototypeParts(walked).meta.dataVersion === targetDataVersion) {
          return { codeVersion: Math.max(0, row.seq - 1), codeContent: walked };
        }
      } catch {
        break;
      }
    }
    if (stateRow?.last_matched_code_content) {
      try {
        const parsed = JSON.parse(stateRow.last_matched_code_content) as CardContent;
        if (prototypeParts(parsed).meta.dataVersion === targetDataVersion) {
          return {
            codeVersion: Math.max(0, stateRow.last_matched_code_version ?? 0),
            codeContent: parsed,
          };
        }
      } catch {
        // Ignore malformed fallback.
      }
    }
    return { codeVersion: currentVersion, codeContent: currentContent };
  });
}

export function createAppMigrationTables(sql: Sql) {
  return sql.withTransaction(
    Effect.gen(function* () {
      const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      const existing = yield* sql<{
        name: string;
      }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_checkpoints'`;
      if (user_version >= APP_MIGRATIONS_SCHEMA_VERSION && existing.length > 0) return;

      yield* sql`CREATE TABLE IF NOT EXISTS app_data_state (
        tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE,
        data_version INTEGER NOT NULL CHECK (data_version >= 1),
        last_matched_code_version INTEGER,
        last_matched_code_content TEXT CHECK (last_matched_code_content IS NULL OR json_valid(last_matched_code_content)),
        updated_at INTEGER NOT NULL
      ) STRICT`;

      yield* sql`CREATE TABLE IF NOT EXISTS app_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        code_version INTEGER NOT NULL CHECK (code_version >= 0),
        data_version INTEGER NOT NULL CHECK (data_version >= 1),
        code_content TEXT NOT NULL CHECK (json_valid(code_content)),
        vfs_snapshot TEXT NOT NULL CHECK (json_valid(vfs_snapshot)),
        created_at INTEGER NOT NULL
      ) STRICT`;

      yield* sql`CREATE TABLE IF NOT EXISTS app_checkpoint_entries (
        checkpoint_id INTEGER NOT NULL REFERENCES app_checkpoints(id) ON DELETE CASCADE,
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        entry_id INTEGER NOT NULL CHECK (entry_id >= 1),
        parent INTEGER,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        folder INTEGER NOT NULL CHECK (folder IN (0, 1)),
        content_id INTEGER,
        size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
        version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
        modified INTEGER NOT NULL,
        PRIMARY KEY (checkpoint_id, entry_id),
        FOREIGN KEY (tab_id, content_id) REFERENCES app_vfs_contents(tab_id, id) ON DELETE CASCADE
      ) STRICT`;

      yield* sql`CREATE INDEX IF NOT EXISTS app_checkpoints_tab_idx
        ON app_checkpoints(tab_id, id DESC)`;
      yield* sql`CREATE INDEX IF NOT EXISTS app_checkpoint_entries_content_idx
        ON app_checkpoint_entries(tab_id, content_id)
        WHERE content_id IS NOT NULL`;

      if (user_version < APP_MIGRATIONS_SCHEMA_VERSION) {
        yield* sql`PRAGMA user_version = ${sql.literal(String(APP_MIGRATIONS_SCHEMA_VERSION))}`;
      }
    }),
  );
}

export class AppMigrationStore {
  constructor(
    private readonly database: Database,
    private readonly appVfs: AppVfsStore,
  ) {}

  initialize(): Promise<void> {
    return this.database.run(createAppMigrationTables(this.database.sql));
  }

  async readDataState(tabId: string): Promise<{
    dataVersion: number;
    lastMatchedCodeVersion: number | null;
    hasMatchedCode: boolean;
    updatedAt: number | null;
  }> {
    const { sql, run } = this.database;
    const [row] = await run(
      sql<{
        data_version: number;
        last_matched_code_version: number | null;
        has_matched_code: number;
        updated_at: number;
      }>`SELECT data_version,
          last_matched_code_version,
          (last_matched_code_content IS NOT NULL) AS has_matched_code,
          updated_at
        FROM app_data_state
        WHERE tab_id = ${tabId}`,
    );
    return {
      dataVersion: row?.data_version ?? DEFAULT_DATA_VERSION,
      lastMatchedCodeVersion: row?.last_matched_code_version ?? null,
      hasMatchedCode: row?.has_matched_code === 1,
      updatedAt: row?.updated_at ?? null,
    };
  }

  async recordMatchedCode(
    tabId: string,
    dataVersion: number,
    codeVersion: number,
    codeContent: CardContent,
  ): Promise<void> {
    const { sql, run } = this.database;
    const now = Date.now();
    await run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [tab] = yield* sql<{ id: string }>`
            SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
          if (!tab) return;
          const [existing] = yield* sql<{
            data_version: number;
            last_matched_code_version: number | null;
            has_matched_code: number;
          }>`SELECT data_version,
              last_matched_code_version,
              (last_matched_code_content IS NOT NULL) AS has_matched_code
            FROM app_data_state
            WHERE tab_id = ${tabId}`;
          if (existing && existing.data_version !== dataVersion) return;
          if (
            existing &&
            existing.last_matched_code_version === codeVersion &&
            existing.has_matched_code === 1
          ) {
            return;
          }
          const serialized = JSON.stringify(codeContent);
          yield* sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
            VALUES (${tabId}, ${dataVersion}, ${codeVersion}, ${serialized}, ${now})
            ON CONFLICT(tab_id) DO UPDATE SET
              last_matched_code_version = excluded.last_matched_code_version,
              last_matched_code_content = excluded.last_matched_code_content,
              updated_at = excluded.updated_at`;
        }),
      ),
    );
  }

  async listCheckpoints(tabId: string): Promise<AppCheckpointSummary[]> {
    const { sql, run } = this.database;
    const rows = await run(
      sql<CheckpointSummaryRow>`SELECT id, tab_id, label, code_version, data_version, vfs_snapshot, created_at
        FROM app_checkpoints
        WHERE tab_id = ${tabId}
        ORDER BY id DESC`,
    );
    return rows.map(mapCheckpointSummary);
  }

  async exportLiveVfsSnapshot(tabId: string): Promise<{
    entries: MemoryVfsSerializedEntry[];
    vfsSeq: number;
    dataVersion: number;
  }> {
    const { sql, run } = this.database;
    return run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [stateRow] = yield* sql<{ data_version: number }>`
            SELECT data_version FROM app_data_state WHERE tab_id = ${tabId}`;
          const [vfsStateRow] = yield* sql<{ seq: number }>`
            SELECT seq FROM app_vfs_state WHERE tab_id = ${tabId}`;
          const rows = yield* sql<VfsEntryRow>`
            SELECT id, parent, name, folder, content_id, size, version, modified
            FROM app_vfs_entries
            WHERE tab_id = ${tabId} AND deleted IS NULL`;
          const paths = buildEntryPaths(rows);
          const sorted = [...rows].sort((a, b) => {
            const pa = paths.get(a.id) ?? "";
            const pb = paths.get(b.id) ?? "";
            return pa < pb ? -1 : pa > pb ? 1 : 0;
          });
          const entries: MemoryVfsSerializedEntry[] = [];
          for (const row of sorted) {
            const path = paths.get(row.id) ?? `/${row.name}`;
            if (row.folder === 1) {
              entries.push({
                path,
                folder: true,
                version: row.version,
                modified: row.modified,
              });
              continue;
            }
            if (row.size === 0 || row.content_id === null) {
              entries.push({
                path,
                folder: false,
                bytes: new Uint8Array(0),
                version: row.version,
                modified: row.modified,
              });
              continue;
            }
            const chunks = yield* sql<{ data: Uint8Array }>`
              SELECT data FROM app_vfs_chunks
              WHERE tab_id = ${tabId} AND content_id = ${row.content_id}
              ORDER BY idx ASC`;
            entries.push({
              path,
              folder: false,
              bytes: concatChunks(
                chunks.map((c) => c.data),
                row.size,
              ),
              version: row.version,
              modified: row.modified,
            });
          }
          return {
            entries,
            vfsSeq: vfsStateRow?.seq ?? 0,
            dataVersion: stateRow?.data_version ?? DEFAULT_DATA_VERSION,
          };
        }),
      ),
    );
  }

  async exportLiveVfsEntries(tabId: string): Promise<MemoryVfsSerializedEntry[]> {
    const snapshot = await this.exportLiveVfsSnapshot(tabId);
    return snapshot.entries;
  }

  /**
   * Atomically snapshots the prior live VFS + matching code revision into a paired checkpoint,
   * swaps live VFS entries with `migratedEntries`, bumps `app_data_state.data_version`, prunes
   * checkpoints beyond `maxCheckpoints`, and garbage-collects unreferenced content chunks.
   */
  atomicSwapWithCheckpoint({
    tabId,
    cardId,
    expectedDataVersion,
    expectedVfsSeq,
    expectedCardVersion,
    targetDataVersion,
    label,
    migratedEntries,
    maxCheckpoints = MAX_APP_CHECKPOINTS_PER_TAB,
  }: {
    tabId: string;
    cardId: string;
    expectedDataVersion: number;
    expectedVfsSeq: number;
    expectedCardVersion?: number;
    targetDataVersion: number;
    label: string;
    migratedEntries: readonly MemoryVfsSerializedEntry[];
    maxCheckpoints?: number;
  }): Promise<{ checkpoint: AppCheckpointSummary; seq: number }> {
    return this.appVfs.serialize(async () => {
      const { sql, run } = this.database;
      const now = Date.now();
      const committed = await run(
        sql.withTransaction(
          Effect.gen(function* () {
            const [tabRow] = yield* sql<{ id: string }>`
              SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
            if (!tabRow) {
              return yield* Effect.fail(new Error("This app tab is no longer open."));
            }

            const [stateRow] = yield* sql<DataStateRow>`
              SELECT data_version, last_matched_code_version, last_matched_code_content, updated_at
              FROM app_data_state
              WHERE tab_id = ${tabId}`;
            const currentDataVersion = stateRow?.data_version ?? DEFAULT_DATA_VERSION;
            if (currentDataVersion !== expectedDataVersion) {
              return yield* Effect.fail(
                new Error(
                  `Live data version changed since the copy was taken (expected v${expectedDataVersion}, found v${currentDataVersion}). Discard and re-run on a fresh copy.`,
                ),
              );
            }

            const [existingVfsState] = yield* sql<VfsStateRow>`
              SELECT next_entry_id, next_content_id, next_revision_id, seq
              FROM app_vfs_state
              WHERE tab_id = ${tabId}`;
            const currentVfsSeq = existingVfsState?.seq ?? 0;
            if (currentVfsSeq !== expectedVfsSeq) {
              return yield* Effect.fail(
                new Error(
                  `Live app files changed since the migration copy was taken (expected VFS seq ${expectedVfsSeq}, found ${currentVfsSeq}). Discard or re-run on a fresh copy so newer live writes are not lost.`,
                ),
              );
            }

            const [cardRow] = yield* sql<{ version: number; content: string }>`
              SELECT version, content FROM canvas_cards
              WHERE tab_id = ${tabId} AND card_id = ${cardId} AND deleted_at IS NULL`;
            if (!cardRow) {
              return yield* Effect.fail(new Error("This app card is no longer available."));
            }
            if (expectedCardVersion !== undefined && cardRow.version !== expectedCardVersion) {
              return yield* Effect.fail(
                new Error(
                  `App code changed while the migration was running (expected revision ${expectedCardVersion}, found ${cardRow.version}). Re-run the migration against the updated code.`,
                ),
              );
            }
            const currentCardContent = JSON.parse(cardRow.content) as CardContent;
            const priorCode = yield* findPriorMatchingCode(
              sql,
              tabId,
              cardId,
              cardRow.version,
              currentCardContent,
              currentDataVersion,
              stateRow,
            );

            // Validate migrated entries before mutating anything.
            if (migratedEntries.length > MAX_ENTRIES) {
              return yield* Effect.fail(
                new FileError(
                  "FileTooLarge",
                  "/",
                  `Migrated VFS exceeds entry limit (${MAX_ENTRIES} entries).`,
                ),
              );
            }
            let migratedTotalBytes = 0;
            for (const entry of migratedEntries) {
              if (!entry.folder) {
                const len = entry.bytes?.byteLength ?? 0;
                if (len > MAX_FILE_BYTES) {
                  return yield* Effect.fail(
                    new FileError(
                      "FileTooLarge",
                      entry.path,
                      `Migrated file "${entry.path}" (${len} bytes) exceeds max file size of ${MAX_FILE_BYTES} bytes.`,
                    ),
                  );
                }
                migratedTotalBytes += len;
              }
            }
            if (migratedTotalBytes > MAX_APP_BYTES) {
              return yield* Effect.fail(
                new FileError(
                  "FileTooLarge",
                  "/",
                  `Migrated files (${migratedTotalBytes} bytes) exceed app storage limit (${MAX_APP_BYTES} bytes).`,
                ),
              );
            }

            // 1. Capture paired checkpoint of current live VFS + prior matching code.
            const liveRows = yield* sql<VfsEntryRow>`
              SELECT id, parent, name, folder, content_id, size, version, modified
              FROM app_vfs_entries
              WHERE tab_id = ${tabId} AND deleted IS NULL`;
            const livePaths = buildEntryPaths(liveRows);
            let priorFileCount = 0;
            let priorTotalBytes = 0;
            const snapshotEntries: {
              path: string;
              folder: boolean;
              size: number;
              version: number;
            }[] = [];
            for (const row of liveRows) {
              const path = livePaths.get(row.id) ?? `/${row.name}`;
              if (row.folder === 0) {
                priorFileCount += 1;
                priorTotalBytes += row.size;
              }
              snapshotEntries.push({
                path,
                folder: row.folder === 1,
                size: row.size,
                version: row.version,
              });
            }
            snapshotEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
            const vfsSnapshotJson = JSON.stringify({
              fileCount: priorFileCount,
              totalBytes: priorTotalBytes,
              entries: snapshotEntries,
            });
            const [insertedCheckpoint] = yield* sql<CheckpointRow>`
              INSERT INTO app_checkpoints(
                tab_id, label, code_version, data_version, code_content, vfs_snapshot, created_at
              ) VALUES (
                ${tabId}, ${label}, ${priorCode.codeVersion}, ${currentDataVersion},
                ${JSON.stringify(priorCode.codeContent)}, ${vfsSnapshotJson}, ${now}
              ) RETURNING id, tab_id, label, code_version, data_version, code_content, vfs_snapshot, created_at`;
            for (const row of liveRows) {
              const path = livePaths.get(row.id) ?? `/${row.name}`;
              yield* sql`INSERT INTO app_checkpoint_entries(
                  checkpoint_id, tab_id, entry_id, parent, name, path, folder, content_id, size, version, modified
                ) VALUES (
                  ${insertedCheckpoint.id}, ${tabId}, ${row.id}, ${row.parent}, ${row.name},
                  ${path}, ${row.folder}, ${row.content_id}, ${row.size}, ${row.version}, ${row.modified}
                )`;
            }

            // 2. Replace live VFS entries with migratedEntries, reusing immutable contents by (size, sha256).
            yield* sql`INSERT INTO app_vfs_state(tab_id) VALUES (${tabId}) ON CONFLICT(tab_id) DO NOTHING`;
            const [vfsState] = yield* sql<VfsStateRow>`
              SELECT next_entry_id, next_content_id, next_revision_id, seq
              FROM app_vfs_state
              WHERE tab_id = ${tabId}`;
            let nextEntryId = vfsState.next_entry_id;
            let nextContentId = vfsState.next_content_id;
            let nextRevisionId = vfsState.next_revision_id;
            const nextSeq = vfsState.seq + 2;

            const existingContents = yield* sql<{ id: number; size: number; sha256: string }>`
              SELECT id, size, sha256 FROM app_vfs_contents WHERE tab_id = ${tabId}`;
            const contentByDigest = new Map<string, number>();
            for (const item of existingContents) {
              contentByDigest.set(`${item.size}:${item.sha256}`, item.id);
            }

            yield* sql`DELETE FROM app_vfs_entries WHERE tab_id = ${tabId}`;
            yield* sql`UPDATE app_vfs_revisions SET content_id = NULL, replaced_id = NULL WHERE tab_id = ${tabId}`;

            const sortedEntries = [...migratedEntries].sort((a, b) => {
              const aDepth = parsePath(a.path).length;
              const bDepth = parsePath(b.path).length;
              if (aDepth !== bDepth) return aDepth - bDepth;
              return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
            });

            const idByPath = new Map<string, number>();
            const ensureParent = (segments: readonly string[], modified: number) =>
              Effect.gen(function* () {
                let parentId: number | null = null;
                for (let i = 0; i < segments.length; i++) {
                  const prefix = formatPath(segments.slice(0, i + 1));
                  let id = idByPath.get(prefix);
                  if (id === undefined) {
                    id = nextEntryId++;
                    yield* sql`INSERT INTO app_vfs_entries(
                        tab_id, id, parent, name, folder, content_id, size, version, modified, deleted
                      ) VALUES (${tabId}, ${id}, ${parentId}, ${segments[i]!}, 1, NULL, 0, 0, ${modified}, NULL)`;
                    idByPath.set(prefix, id);
                  }
                  parentId = id;
                }
                return parentId;
              });

            for (const item of sortedEntries) {
              const segments = parsePath(item.path);
              if (segments.length === 0) continue;
              const fullPath = formatPath(segments);
              const name = segments.at(-1)!;
              const parentId = yield* ensureParent(segments.slice(0, -1), item.modified || now);
              if (item.folder) {
                if (!idByPath.has(fullPath)) {
                  const id = nextEntryId++;
                  yield* sql`INSERT INTO app_vfs_entries(
                      tab_id, id, parent, name, folder, content_id, size, version, modified, deleted
                    ) VALUES (${tabId}, ${id}, ${parentId}, ${name}, 1, NULL, 0, 0, ${item.modified || now}, NULL)`;
                  idByPath.set(fullPath, id);
                }
                continue;
              }
              const bytes = item.bytes ?? new Uint8Array(0);
              const sha256 = createHash("sha256").update(bytes).digest("hex");
              const digestKey = `${bytes.byteLength}:${sha256}`;
              let contentId = contentByDigest.get(digestKey);
              if (contentId === undefined) {
                contentId = nextContentId++;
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
                contentByDigest.set(digestKey, contentId);
              }
              const id = nextEntryId++;
              const version = Math.max(1, item.version || 1);
              const modified = item.modified || now;
              yield* sql`INSERT INTO app_vfs_entries(
                  tab_id, id, parent, name, folder, content_id, size, version, modified, deleted
                ) VALUES (
                  ${tabId}, ${id}, ${parentId}, ${name}, 0, ${contentId}, ${bytes.byteLength},
                  ${version}, ${modified}, NULL
                )`;
              idByPath.set(fullPath, id);
              const revId = nextRevisionId++;
              yield* sql`INSERT INTO app_vfs_revisions(
                  tab_id, id, entry_id, author, action, path, from_path, content_id, replaced_id, created_at
                ) VALUES (${tabId}, ${revId}, ${id}, 'person', 'write', ${fullPath}, NULL, ${contentId}, NULL, ${now})`;
            }

            yield* sql`UPDATE app_vfs_state
              SET next_entry_id = ${nextEntryId},
                  next_content_id = ${nextContentId},
                  next_revision_id = ${nextRevisionId},
                  seq = ${nextSeq}
              WHERE tab_id = ${tabId}`;

            // 3. Update host-owned data_version and last matched code snapshot.
            yield* sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
              VALUES (${tabId}, ${targetDataVersion}, ${cardRow.version}, ${cardRow.content}, ${now})
              ON CONFLICT(tab_id) DO UPDATE SET
                data_version = excluded.data_version,
                last_matched_code_version = excluded.last_matched_code_version,
                last_matched_code_content = excluded.last_matched_code_content,
                updated_at = excluded.updated_at`;

            // 4. Prune checkpoints beyond bounded retention and GC unreferenced chunks.
            const keep = Math.max(1, maxCheckpoints);
            yield* sql`DELETE FROM app_checkpoints
              WHERE tab_id = ${tabId}
                AND id NOT IN (
                  SELECT id FROM app_checkpoints
                  WHERE tab_id = ${tabId}
                  ORDER BY id DESC
                  LIMIT ${keep}
                )`;
            yield* gcUnreferencedContentsSql(sql, tabId);

            return { checkpoint: mapCheckpointSummary(insertedCheckpoint), seq: nextSeq };
          }),
        ),
      );
      this.appVfs.notifyExternalReset(tabId, committed.seq);
      return committed;
    });
  }

  /**
   * Atomically restores a paired checkpoint: replaces live VFS entries from the checkpoint's
   * immutable content references, commits a new card revision restoring the checkpoint's code
   * content (if changed), updates `app_data_state.data_version`, and runs chunk GC.
   */
  restoreCheckpoint({
    tabId,
    cardId,
    checkpointId,
  }: {
    tabId: string;
    cardId: string;
    checkpointId: number;
  }): Promise<RestoreCheckpointResult> {
    return this.appVfs.serialize(async () => {
      const { sql, run } = this.database;
      const now = Date.now();
      try {
        const restored = await run(
          sql.withTransaction(
            Effect.gen(function* () {
              const [tabRow] = yield* sql<{ id: string }>`
                SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
              if (!tabRow) {
                return yield* Effect.fail(new Error("This app tab is no longer open."));
              }

              const [checkpointRow] = yield* sql<CheckpointRow>`
                SELECT id, tab_id, label, code_version, data_version, code_content, vfs_snapshot, created_at
                FROM app_checkpoints
                WHERE id = ${checkpointId} AND tab_id = ${tabId}`;
              if (!checkpointRow) {
                return yield* Effect.fail(new Error("That checkpoint is no longer available."));
              }

              const targetCodeContent = JSON.parse(checkpointRow.code_content) as CardContent;
              for (const record of Object.values(targetCodeContent)) {
                validatePrototypeRecord(record);
              }
              const problems = checkPrototypeContent(targetCodeContent);
              if (problems.length > 0) {
                return yield* Effect.fail(
                  new Error(`Checkpoint code is invalid: ${problems.join(" ")}`),
                );
              }

              const entries = yield* sql<CheckpointEntryRow>`
                SELECT checkpoint_id, tab_id, entry_id, parent, name, path, folder, content_id, size, version, modified
                FROM app_checkpoint_entries
                WHERE checkpoint_id = ${checkpointId} AND tab_id = ${tabId}`;

              yield* sql`INSERT INTO app_vfs_state(tab_id) VALUES (${tabId}) ON CONFLICT(tab_id) DO NOTHING`;
              const [vfsState] = yield* sql<VfsStateRow>`
                SELECT next_entry_id, next_content_id, next_revision_id, seq
                FROM app_vfs_state
                WHERE tab_id = ${tabId}`;
              let nextEntryId = vfsState.next_entry_id;
              let nextRevisionId = vfsState.next_revision_id;
              const nextSeq = vfsState.seq + 2;

              yield* sql`DELETE FROM app_vfs_entries WHERE tab_id = ${tabId}`;
              yield* sql`UPDATE app_vfs_revisions SET content_id = NULL, replaced_id = NULL WHERE tab_id = ${tabId}`;

              const sorted = [...entries].sort((a, b) => {
                const aDepth = parsePath(a.path).length;
                const bDepth = parsePath(b.path).length;
                if (aDepth !== bDepth) return aDepth - bDepth;
                return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
              });
              const idMap = new Map<number, number>();
              for (const item of sorted) {
                const newId = nextEntryId++;
                idMap.set(item.entry_id, newId);
                const mappedParent = item.parent === null ? null : (idMap.get(item.parent) ?? null);
                yield* sql`INSERT INTO app_vfs_entries(
                    tab_id, id, parent, name, folder, content_id, size, version, modified, deleted
                  ) VALUES (
                    ${tabId}, ${newId}, ${mappedParent}, ${item.name}, ${item.folder},
                    ${item.content_id}, ${item.size}, ${item.version}, ${item.modified}, NULL
                  )`;
                const revId = nextRevisionId++;
                yield* sql`INSERT INTO app_vfs_revisions(
                    tab_id, id, entry_id, author, action, path, from_path, content_id, replaced_id, created_at
                  ) VALUES (
                    ${tabId}, ${revId}, ${newId}, 'person', 'restore', ${item.path}, NULL,
                    ${item.content_id}, NULL, ${now}
                  )`;
              }

              yield* sql`UPDATE app_vfs_state
                SET next_entry_id = ${nextEntryId},
                    next_revision_id = ${nextRevisionId},
                    seq = ${nextSeq}
                WHERE tab_id = ${tabId}`;

              // Restore code revision on canvas_cards if content differs.
              const [cardRow] = yield* sql<{ version: number; content: string }>`
                SELECT version, content FROM canvas_cards
                WHERE tab_id = ${tabId} AND card_id = ${cardId} AND deleted_at IS NULL`;
              if (!cardRow) {
                return yield* Effect.fail(new Error("This app card is no longer available."));
              }
              const currentContent = JSON.parse(cardRow.content) as CardContent;
              const ops = computeContentDiffOps(currentContent, targetCodeContent);
              let nextCardVersion = cardRow.version;
              const codeChanged = ops.length > 0;
              if (codeChanged) {
                yield* ensureCanvasIdsOwnedByCard(sql, tabId, cardId, targetCodeContent);
                const applied = applyOps(currentContent, ops);
                nextCardVersion = cardRow.version + 1;
                const serializedTarget = JSON.stringify(applied.content);
                yield* sql`UPDATE canvas_cards
                  SET version = ${nextCardVersion}, content = ${serializedTarget}
                  WHERE tab_id = ${tabId} AND card_id = ${cardId}`;
                const requestId = `checkpoint-restore-${checkpointRow.id}-${randomUUID().slice(0, 8)}`;
                const label = `Restore checkpoint: ${checkpointRow.label}`.slice(0, 160);
                const opsJson = JSON.stringify(ops);
                const inverseJson = JSON.stringify(applied.inverse);
                const hash = createHash("sha256")
                  .update(`${tabId}:${cardId}:${checkpointRow.id}:${requestId}`)
                  .digest("hex");
                const writtenResult: CanvasWritten = {
                  ok: true,
                  version: nextCardVersion,
                  refs: {},
                  replayedOver: [],
                  kept: [],
                  label,
                };
                const bytes = Buffer.byteLength(opsJson) + Buffer.byteLength(inverseJson);
                yield* sql`INSERT INTO canvas_requests(tab_id, request_id, request_hash, result, created_at)
                  VALUES (${tabId}, ${requestId}, ${hash}, ${JSON.stringify(writtenResult)}, ${now})`;
                yield* sql`INSERT INTO canvas_history(
                    tab_id, scope, seq, request_id, request_hash, actor, kind, undoes, turn_id, label,
                    ops, inverse, result, bytes, created_at
                  ) VALUES (
                    ${tabId}, ${cardId}, ${nextCardVersion}, ${requestId}, ${hash}, 'person', 'do',
                    NULL, NULL, ${label}, ${opsJson}, ${inverseJson}, ${JSON.stringify(writtenResult)},
                    ${bytes}, ${now}
                  )`;
              }

              yield* sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
                VALUES (${tabId}, ${checkpointRow.data_version}, ${nextCardVersion}, ${checkpointRow.code_content}, ${now})
                ON CONFLICT(tab_id) DO UPDATE SET
                  data_version = excluded.data_version,
                  last_matched_code_version = excluded.last_matched_code_version,
                  last_matched_code_content = excluded.last_matched_code_content,
                  updated_at = excluded.updated_at`;

              yield* gcUnreferencedContentsSql(sql, tabId);

              return {
                checkpoint: mapCheckpointSummary(checkpointRow),
                dataVersion: checkpointRow.data_version,
                cardVersion: nextCardVersion,
                codeChanged,
                seq: nextSeq,
              };
            }),
          ),
        );
        this.appVfs.notifyExternalReset(tabId, restored.seq);
        return {
          ok: true,
          checkpoint: restored.checkpoint,
          dataVersion: restored.dataVersion,
          cardVersion: restored.cardVersion,
          codeChanged: restored.codeChanged,
        };
      } catch (failure) {
        return {
          ok: false,
          error: failure instanceof Error ? failure.message : "Could not restore checkpoint.",
        };
      }
    });
  }

  /**
   * Restores the saved `last_matched_code_content` that matches the live `data_version`
   * without mutating any live VFS files, revisions, or `data_version`.
   */
  revertToMatchedCode({
    tabId,
    cardId,
  }: {
    tabId: string;
    cardId: string;
  }): Promise<RevertMatchedCodeResult> {
    return this.appVfs.serialize(async () => {
      const { sql, run } = this.database;
      const now = Date.now();
      try {
        const reverted = await run(
          sql.withTransaction(
            Effect.gen(function* () {
              const [tabRow] = yield* sql<{ id: string }>`
                SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
              if (!tabRow) {
                return yield* Effect.fail(new Error("This app tab is no longer open."));
              }

              const [stateRow] = yield* sql<DataStateRow>`
                SELECT data_version, last_matched_code_version, last_matched_code_content, updated_at
                FROM app_data_state
                WHERE tab_id = ${tabId}`;
              const hostDataVersion = stateRow?.data_version ?? DEFAULT_DATA_VERSION;
              if (!stateRow?.last_matched_code_content) {
                return yield* Effect.fail(
                  new Error(
                    `No saved code revision matching live data v${hostDataVersion} is available to revert to.`,
                  ),
                );
              }

              const targetCodeContent = JSON.parse(
                stateRow.last_matched_code_content,
              ) as CardContent;
              for (const record of Object.values(targetCodeContent)) {
                validatePrototypeRecord(record);
              }
              const problems = checkPrototypeContent(targetCodeContent);
              if (problems.length > 0) {
                return yield* Effect.fail(
                  new Error(`Saved code revision is invalid: ${problems.join(" ")}`),
                );
              }
              const targetParts = prototypeParts(targetCodeContent);
              if (checkAppApiCompatibility(targetParts.meta.api) !== "supported") {
                return yield* Effect.fail(
                  new Error(
                    `Saved code revision targets unsupported Scope API v${targetParts.meta.api}.`,
                  ),
                );
              }
              if (targetParts.meta.dataVersion !== hostDataVersion) {
                return yield* Effect.fail(
                  new Error(
                    `Saved code revision expects data v${targetParts.meta.dataVersion}, not live data v${hostDataVersion}.`,
                  ),
                );
              }

              const [cardRow] = yield* sql<{ version: number; content: string }>`
                SELECT version, content FROM canvas_cards
                WHERE tab_id = ${tabId} AND card_id = ${cardId} AND deleted_at IS NULL`;
              if (!cardRow) {
                return yield* Effect.fail(new Error("This app card is no longer available."));
              }
              const currentContent = JSON.parse(cardRow.content) as CardContent;
              const ops = computeContentDiffOps(currentContent, targetCodeContent);
              let nextCardVersion = cardRow.version;
              const codeChanged = ops.length > 0;
              if (codeChanged) {
                yield* ensureCanvasIdsOwnedByCard(sql, tabId, cardId, targetCodeContent);
                const applied = applyOps(currentContent, ops);
                nextCardVersion = cardRow.version + 1;
                const serializedTarget = JSON.stringify(applied.content);
                yield* sql`UPDATE canvas_cards
                  SET version = ${nextCardVersion}, content = ${serializedTarget}
                  WHERE tab_id = ${tabId} AND card_id = ${cardId}`;
                const requestId = `revert-matched-code-v${hostDataVersion}-${randomUUID().slice(0, 8)}`;
                const label = `Stay on previous version (data v${hostDataVersion})`;
                const opsJson = JSON.stringify(ops);
                const inverseJson = JSON.stringify(applied.inverse);
                const hash = createHash("sha256")
                  .update(`${tabId}:${cardId}:${hostDataVersion}:${requestId}`)
                  .digest("hex");
                const writtenResult: CanvasWritten = {
                  ok: true,
                  version: nextCardVersion,
                  refs: {},
                  replayedOver: [],
                  kept: [],
                  label,
                };
                const bytes = Buffer.byteLength(opsJson) + Buffer.byteLength(inverseJson);
                yield* sql`INSERT INTO canvas_requests(tab_id, request_id, request_hash, result, created_at)
                  VALUES (${tabId}, ${requestId}, ${hash}, ${JSON.stringify(writtenResult)}, ${now})`;
                yield* sql`INSERT INTO canvas_history(
                    tab_id, scope, seq, request_id, request_hash, actor, kind, undoes, turn_id, label,
                    ops, inverse, result, bytes, created_at
                  ) VALUES (
                    ${tabId}, ${cardId}, ${nextCardVersion}, ${requestId}, ${hash}, 'person', 'do',
                    NULL, NULL, ${label}, ${opsJson}, ${inverseJson}, ${JSON.stringify(writtenResult)},
                    ${bytes}, ${now}
                  )`;
              }

              yield* sql`UPDATE app_data_state
                SET last_matched_code_version = ${nextCardVersion},
                    updated_at = ${now}
                WHERE tab_id = ${tabId}`;

              return {
                dataVersion: hostDataVersion,
                cardVersion: nextCardVersion,
                codeChanged,
              };
            }),
          ),
        );
        return {
          ok: true,
          dataVersion: reverted.dataVersion,
          cardVersion: reverted.cardVersion,
          codeChanged: reverted.codeChanged,
        };
      } catch (failure) {
        return {
          ok: false,
          error: failure instanceof Error ? failure.message : "Could not revert to previous code.",
        };
      }
    });
  }

  /**
   * Deletes one checkpoint and immediately garbage-collects any content chunks that are
   * no longer referenced by live/trashed VFS entries or remaining checkpoints.
   */
  deleteCheckpoint({
    tabId,
    checkpointId,
  }: {
    tabId: string;
    checkpointId: number;
  }): Promise<
    | { readonly ok: true; readonly deletedId: number; readonly label: string }
    | { readonly ok: false; readonly error: string }
  > {
    return this.appVfs.serialize(async () => {
      const { sql, run } = this.database;
      try {
        return await run(
          sql.withTransaction(
            Effect.gen(function* () {
              const [tabRow] = yield* sql<{ id: string }>`
                SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
              if (!tabRow) {
                return yield* Effect.fail(new Error("This app tab is no longer open."));
              }
              const deleted = yield* sql<{ id: number; label: string }>`
                DELETE FROM app_checkpoints
                WHERE id = ${checkpointId} AND tab_id = ${tabId}
                RETURNING id, label`;
              if (deleted.length === 0) {
                return { ok: false as const, error: "That checkpoint is no longer available." };
              }
              yield* gcUnreferencedContentsSql(sql, tabId);
              return { ok: true as const, deletedId: deleted[0]!.id, label: deleted[0]!.label };
            }),
          ),
        );
      } catch (failure) {
        return {
          ok: false as const,
          error: failure instanceof Error ? failure.message : "Could not delete checkpoint.",
        };
      }
    });
  }
}
