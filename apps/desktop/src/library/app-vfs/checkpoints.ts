import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { AppCheckpointSummary } from "../../capabilities/migrations/contract.ts";
import type { MemoryVfsSerializedEntry } from "../../capabilities/vfs/memory.ts";
import { FileError, formatPath, parsePath } from "../../capabilities/vfs/paths.ts";
import type { VfsLimits } from "../../capabilities/vfs/types.ts";
import {
  gcUnreferencedContentsInTx,
  insertContentWithChunksInTx,
  readContentBytesInTx,
} from "./chunks.ts";
import { buildEntryPaths, type LiveEntryRow, type Sql, type StateRow } from "./schema.ts";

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

export type StoredCheckpoint = {
  readonly summary: AppCheckpointSummary;
  readonly codeContentJson: string;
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

export function exportLiveSnapshotInTx(sql: Sql, tabId: string) {
  return Effect.gen(function* () {
    const [vfsStateRow] = yield* sql<{ seq: number }>`
      SELECT seq FROM app_vfs_state WHERE tab_id = ${tabId}`;
    const rows = yield* sql<LiveEntryRow>`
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
        entries.push({ path, folder: true, version: row.version, modified: row.modified });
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
      const bytes = yield* readContentBytesInTx(sql, tabId, row.content_id, row.size);
      entries.push({ path, folder: false, bytes, version: row.version, modified: row.modified });
    }
    return { entries, vfsSeq: vfsStateRow?.seq ?? 0 };
  });
}

export function readLiveSeqInTx(sql: Sql, tabId: string) {
  return Effect.map(
    sql<{ seq: number }>`SELECT seq FROM app_vfs_state WHERE tab_id = ${tabId}`,
    ([row]) => row?.seq ?? 0,
  );
}

export function listCheckpointsInTx(sql: Sql, tabId: string) {
  return Effect.map(
    sql<CheckpointSummaryRow>`SELECT id, tab_id, label, code_version, data_version, vfs_snapshot, created_at
      FROM app_checkpoints
      WHERE tab_id = ${tabId}
      ORDER BY id DESC`,
    (rows) => rows.map(mapCheckpointSummary),
  );
}

export function readCheckpointInTx(sql: Sql, tabId: string, checkpointId: number) {
  return Effect.map(
    sql<CheckpointRow>`SELECT id, tab_id, label, code_version, data_version, code_content, vfs_snapshot, created_at
      FROM app_checkpoints
      WHERE id = ${checkpointId} AND tab_id = ${tabId}`,
    ([row]): StoredCheckpoint | null =>
      row ? { summary: mapCheckpointSummary(row), codeContentJson: row.code_content } : null,
  );
}

export function validateMigratedEntries(
  migratedEntries: readonly MemoryVfsSerializedEntry[],
  limits: VfsLimits,
): Effect.Effect<void, FileError> {
  if (migratedEntries.length > limits.maxEntries) {
    return Effect.fail(
      new FileError(
        "FileTooLarge",
        "/",
        `Migrated VFS exceeds entry limit (${limits.maxEntries} entries).`,
      ),
    );
  }
  let migratedTotalBytes = 0;
  for (const entry of migratedEntries) {
    if (!entry.folder) {
      const len = entry.bytes?.byteLength ?? 0;
      if (len > limits.maxFileBytes) {
        return Effect.fail(
          new FileError(
            "FileTooLarge",
            entry.path,
            `Migrated file "${entry.path}" (${len} bytes) exceeds max file size of ${limits.maxFileBytes} bytes.`,
          ),
        );
      }
      migratedTotalBytes += len;
    }
  }
  if (migratedTotalBytes > limits.maxAppBytes) {
    return Effect.fail(
      new FileError(
        "FileTooLarge",
        "/",
        `Migrated files (${migratedTotalBytes} bytes) exceed app storage limit (${limits.maxAppBytes} bytes).`,
      ),
    );
  }
  return Effect.void;
}

export function captureCheckpointInTx(
  sql: Sql,
  {
    tabId,
    label,
    codeVersion,
    dataVersion,
    codeContentJson,
    now,
  }: {
    tabId: string;
    label: string;
    codeVersion: number;
    dataVersion: number;
    codeContentJson: string;
    now: number;
  },
) {
  return Effect.gen(function* () {
    const liveRows = yield* sql<LiveEntryRow>`
      SELECT id, parent, name, folder, content_id, size, version, modified
      FROM app_vfs_entries
      WHERE tab_id = ${tabId} AND deleted IS NULL`;
    const livePaths = buildEntryPaths(liveRows);
    let priorFileCount = 0;
    let priorTotalBytes = 0;
    const snapshotEntries: { path: string; folder: boolean; size: number; version: number }[] = [];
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
    const [inserted] = yield* sql<CheckpointRow>`
      INSERT INTO app_checkpoints(
        tab_id, label, code_version, data_version, code_content, vfs_snapshot, created_at
      ) VALUES (
        ${tabId}, ${label}, ${codeVersion}, ${dataVersion},
        ${codeContentJson}, ${vfsSnapshotJson}, ${now}
      ) RETURNING id, tab_id, label, code_version, data_version, code_content, vfs_snapshot, created_at`;
    for (const row of liveRows) {
      const path = livePaths.get(row.id) ?? `/${row.name}`;
      yield* sql`INSERT INTO app_checkpoint_entries(
          checkpoint_id, tab_id, entry_id, parent, name, path, folder, content_id, size, version, modified
        ) VALUES (
          ${inserted.id}, ${tabId}, ${row.id}, ${row.parent}, ${row.name},
          ${path}, ${row.folder}, ${row.content_id}, ${row.size}, ${row.version}, ${row.modified}
        )`;
    }
    return mapCheckpointSummary(inserted);
  });
}

export function replaceLiveVfsInTx(
  sql: Sql,
  {
    tabId,
    expectedVfsSeq,
    migratedEntries,
    limits,
    now,
  }: {
    tabId: string;
    expectedVfsSeq?: number;
    migratedEntries: readonly MemoryVfsSerializedEntry[];
    limits: VfsLimits;
    now: number;
  },
) {
  return Effect.gen(function* () {
    if (expectedVfsSeq !== undefined) {
      const currentSeq = yield* readLiveSeqInTx(sql, tabId);
      if (currentSeq !== expectedVfsSeq) {
        return yield* Effect.fail(
          new Error(
            `Live app files changed since the migration copy was taken (expected VFS seq ${expectedVfsSeq}, found ${currentSeq}). Discard or re-run on a fresh copy so newer live writes are not lost.`,
          ),
        );
      }
    }
    yield* validateMigratedEntries(migratedEntries, limits);

    yield* sql`INSERT INTO app_vfs_state(tab_id) VALUES (${tabId}) ON CONFLICT(tab_id) DO NOTHING`;
    const [vfsState] = yield* sql<StateRow>`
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
        yield* insertContentWithChunksInTx(sql, tabId, contentId, bytes, sha256);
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

    return { seq: nextSeq };
  });
}

export function restoreCheckpointVfsInTx(
  sql: Sql,
  { tabId, checkpointId, now }: { tabId: string; checkpointId: number; now: number },
) {
  return Effect.gen(function* () {
    const entries = yield* sql<CheckpointEntryRow>`
      SELECT checkpoint_id, tab_id, entry_id, parent, name, path, folder, content_id, size, version, modified
      FROM app_checkpoint_entries
      WHERE checkpoint_id = ${checkpointId} AND tab_id = ${tabId}`;

    yield* sql`INSERT INTO app_vfs_state(tab_id) VALUES (${tabId}) ON CONFLICT(tab_id) DO NOTHING`;
    const [vfsState] = yield* sql<StateRow>`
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
    yield* gcUnreferencedContentsInTx(sql, tabId);

    return { seq: nextSeq };
  });
}

export function pruneCheckpointsInTx(sql: Sql, tabId: string, maxCheckpoints: number) {
  return Effect.gen(function* () {
    const keep = Math.max(1, maxCheckpoints);
    yield* sql`DELETE FROM app_checkpoints
      WHERE tab_id = ${tabId}
        AND id NOT IN (
          SELECT id FROM app_checkpoints
          WHERE tab_id = ${tabId}
          ORDER BY id DESC
          LIMIT ${keep}
        )`;
    yield* gcUnreferencedContentsInTx(sql, tabId);
  });
}

export function deleteCheckpointInTx(sql: Sql, tabId: string, checkpointId: number) {
  return Effect.gen(function* () {
    const deleted = yield* sql<{ id: number; label: string }>`
      DELETE FROM app_checkpoints
      WHERE id = ${checkpointId} AND tab_id = ${tabId}
      RETURNING id, label`;
    if (deleted.length === 0) {
      return { ok: false as const, error: "That checkpoint is no longer available." };
    }
    yield* gcUnreferencedContentsInTx(sql, tabId);
    return { ok: true as const, deletedId: deleted[0]!.id, label: deleted[0]!.label };
  });
}
