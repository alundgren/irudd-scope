import { Effect } from "effect";
import type { AppCheckpointSummary, VfsDiff } from "../../capabilities/migrations/contract.ts";
import { computeVolumeDiff, type VolumeDiffItem } from "../../capabilities/migrations/diff.ts";
import { gcUnreferencedContentsInTx } from "./chunks.ts";
import {
  LIVE_VOLUME_ID,
  STAGING_VOLUME_ID,
  buildEntryPaths,
  checkpointVolumeId,
  type LiveEntryRow,
  type Sql,
  type StateRow,
  type VolumeRow,
} from "./schema.ts";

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

type DiffEntryRow = LiveEntryRow & {
  sha256: string | null;
};

export type StoredCheckpoint = {
  readonly summary: AppCheckpointSummary;
  readonly codeContentJson: string;
};

export type StoredVolumeInfo = {
  readonly volumeId: string;
  readonly nextEntryId: number;
  readonly seq: number;
  readonly metadata: unknown;
  readonly createdAt: number;
  readonly updatedAt: number;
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

export function readLiveSeqInTx(sql: Sql, tabId: string) {
  return Effect.map(
    sql<{ seq: number }>`
      SELECT seq FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${LIVE_VOLUME_ID}`,
    ([row]) => row?.seq ?? 0,
  );
}

export function readVolumeMetadataInTx(
  sql: Sql,
  tabId: string,
  volumeId: string,
): Effect.Effect<StoredVolumeInfo | null, unknown> {
  return Effect.map(
    sql<VolumeRow>`
      SELECT tab_id, volume_id, next_entry_id, seq, metadata, created_at, updated_at
      FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${volumeId}`,
    ([row]): StoredVolumeInfo | null => {
      if (!row) return null;
      let metadata: unknown = null;
      if (row.metadata !== null) {
        try {
          metadata = JSON.parse(row.metadata);
        } catch {
          metadata = null;
        }
      }
      return {
        volumeId: row.volume_id,
        nextEntryId: row.next_entry_id,
        seq: row.seq,
        metadata,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },
  );
}

/**
 * Zero-copy clones all non-deleted entries from `sourceVolumeId` into `targetVolumeId` in SQL,
 * sharing immutable `app_vfs_contents` rows directly without reading blob bytes.
 */
export function cloneVolumeInTx(
  sql: Sql,
  tabId: string,
  sourceVolumeId: string,
  targetVolumeId: string,
  { now, metadata = null }: { now: number; metadata?: unknown },
) {
  return Effect.gen(function* () {
    if (sourceVolumeId === targetVolumeId) {
      return yield* Effect.fail(new Error("Cannot clone a VFS volume onto itself."));
    }
    const [sourceVol] = yield* sql<Pick<VolumeRow, "next_entry_id" | "seq">>`
      SELECT next_entry_id, seq
      FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${sourceVolumeId}`;
    if (!sourceVol && sourceVolumeId !== LIVE_VOLUME_ID) {
      return yield* Effect.fail(new Error(`Source VFS volume "${sourceVolumeId}" was not found.`));
    }
    const nextEntryId = sourceVol?.next_entry_id ?? 1;
    const sourceSeq = sourceVol?.seq ?? 0;
    const metadataJson =
      metadata === null || metadata === undefined ? null : JSON.stringify(metadata);

    yield* sql`DELETE FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${targetVolumeId}`;
    yield* sql`INSERT INTO app_vfs_volumes(
        tab_id, volume_id, next_entry_id, seq, metadata, created_at, updated_at
      ) VALUES (
        ${tabId}, ${targetVolumeId}, ${nextEntryId}, 0, ${metadataJson}, ${now}, ${now}
      )`;

    yield* sql`INSERT INTO app_vfs_entries(
        tab_id, volume_id, id, parent, name, folder, content_id, size, version, modified, deleted
      )
      SELECT
        tab_id, ${targetVolumeId}, id, parent, name, folder, content_id, size, version, modified, NULL
      FROM app_vfs_entries
      WHERE tab_id = ${tabId} AND volume_id = ${sourceVolumeId} AND deleted IS NULL`;

    const [countRow] = yield* sql<{ n: number }>`
      SELECT count(*) AS n
      FROM app_vfs_entries
      WHERE tab_id = ${tabId} AND volume_id = ${targetVolumeId}`;

    return { sourceSeq, entryCount: Number(countRow.n) };
  });
}

export function deleteVolumeInTx(sql: Sql, tabId: string, volumeId: string) {
  return Effect.gen(function* () {
    if (volumeId === LIVE_VOLUME_ID) {
      return yield* Effect.fail(new Error("Cannot delete the live VFS volume directly."));
    }
    const deleted = yield* sql<{ volume_id: string }>`
      DELETE FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${volumeId}
      RETURNING volume_id`;
    if (deleted.length === 0) return false;
    yield* gcUnreferencedContentsInTx(sql, tabId);
    return true;
  });
}

function readVolumeDiffItemsInTx(sql: Sql, tabId: string, volumeId: string) {
  return Effect.gen(function* () {
    const rows = yield* sql<DiffEntryRow>`
      SELECT
        e.id, e.parent, e.name, e.folder, e.content_id, e.size, e.version, e.modified,
        c.sha256 AS sha256
      FROM app_vfs_entries e
      LEFT JOIN app_vfs_contents c
        ON c.tab_id = e.tab_id AND c.id = e.content_id
      WHERE e.tab_id = ${tabId} AND e.volume_id = ${volumeId} AND e.deleted IS NULL`;
    const paths = buildEntryPaths(rows);
    const items: VolumeDiffItem[] = rows.map((row) => ({
      path: paths.get(row.id) ?? `/${row.name}`,
      folder: row.folder === 1,
      contentId: row.content_id,
      size: row.size,
      version: row.version,
      sha256: row.sha256,
    }));
    return items;
  });
}

/**
 * Fast SQLite volume diff comparing two volumes of a tab using entry metadata and content
 * digests without reading chunk bytes.
 */
export function diffVolumesInTx(
  sql: Sql,
  tabId: string,
  baseVolumeId: string,
  targetVolumeId: string,
): Effect.Effect<VfsDiff, unknown> {
  return Effect.gen(function* () {
    const before = yield* readVolumeDiffItemsInTx(sql, tabId, baseVolumeId);
    const after = yield* readVolumeDiffItemsInTx(sql, tabId, targetVolumeId);
    return computeVolumeDiff(before, after);
  });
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
      WHERE tab_id = ${tabId} AND volume_id = ${LIVE_VOLUME_ID} AND deleted IS NULL`;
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

    yield* cloneVolumeInTx(sql, tabId, LIVE_VOLUME_ID, checkpointVolumeId(inserted.id), { now });
    return mapCheckpointSummary(inserted);
  });
}

function replaceLiveFromVolumeInTx(
  sql: Sql,
  {
    tabId,
    sourceVolumeId,
    now,
    action,
  }: {
    tabId: string;
    sourceVolumeId: string;
    now: number;
    action: "write" | "restore";
  },
) {
  return Effect.gen(function* () {
    const [sourceVol] = yield* sql<Pick<VolumeRow, "next_entry_id">>`
      SELECT next_entry_id
      FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${sourceVolumeId}`;
    if (!sourceVol) {
      return yield* Effect.fail(new Error(`Source VFS volume "${sourceVolumeId}" was not found.`));
    }

    yield* sql`INSERT INTO app_vfs_state(tab_id) VALUES (${tabId}) ON CONFLICT(tab_id) DO NOTHING`;
    yield* sql`INSERT INTO app_vfs_volumes(tab_id, volume_id, created_at, updated_at)
      VALUES (${tabId}, ${LIVE_VOLUME_ID}, ${now}, ${now})
      ON CONFLICT(tab_id, volume_id) DO NOTHING`;

    const [vfsState] = yield* sql<StateRow>`
      SELECT next_content_id, next_revision_id
      FROM app_vfs_state
      WHERE tab_id = ${tabId}`;
    const [liveVol] = yield* sql<Pick<VolumeRow, "next_entry_id" | "seq">>`
      SELECT next_entry_id, seq
      FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${LIVE_VOLUME_ID}`;

    const nextSeq = liveVol.seq + 2;
    let nextRevisionId = vfsState.next_revision_id;

    // Clear all live entries (including soft-deleted entries) and stale revision content links.
    yield* sql`DELETE FROM app_vfs_entries
      WHERE tab_id = ${tabId} AND volume_id = ${LIVE_VOLUME_ID}`;
    yield* sql`UPDATE app_vfs_revisions
      SET content_id = NULL, replaced_id = NULL
      WHERE tab_id = ${tabId}`;

    // Zero-copy SQL copy from source volume into live volume.
    yield* sql`INSERT INTO app_vfs_entries(
        tab_id, volume_id, id, parent, name, folder, content_id, size, version, modified, deleted
      )
      SELECT
        tab_id, ${LIVE_VOLUME_ID}, id, parent, name, folder, content_id, size, version, modified, NULL
      FROM app_vfs_entries
      WHERE tab_id = ${tabId} AND volume_id = ${sourceVolumeId} AND deleted IS NULL`;

    const copiedRows = yield* sql<LiveEntryRow>`
      SELECT id, parent, name, folder, content_id, size, version, modified
      FROM app_vfs_entries
      WHERE tab_id = ${tabId} AND volume_id = ${LIVE_VOLUME_ID} AND deleted IS NULL`;
    const copiedPaths = buildEntryPaths(copiedRows);
    let maxCopiedId = 0;
    for (const row of copiedRows) {
      if (row.id > maxCopiedId) maxCopiedId = row.id;
      if (action === "write" && row.folder === 1) continue;
      const revId = nextRevisionId++;
      const path = copiedPaths.get(row.id) ?? `/${row.name}`;
      yield* sql`INSERT INTO app_vfs_revisions(
          tab_id, id, entry_id, author, action, path, from_path, content_id, replaced_id, created_at
        ) VALUES (
          ${tabId}, ${revId}, ${row.id}, 'person', ${action}, ${path}, NULL,
          ${row.content_id}, NULL, ${now}
        )`;
    }

    const nextEntryId = Math.max(liveVol.next_entry_id, sourceVol.next_entry_id, maxCopiedId + 1);
    yield* sql`UPDATE app_vfs_state
      SET next_revision_id = ${nextRevisionId}
      WHERE tab_id = ${tabId}`;
    yield* sql`UPDATE app_vfs_volumes
      SET next_entry_id = ${nextEntryId},
          seq = ${nextSeq},
          updated_at = ${now}
      WHERE tab_id = ${tabId} AND volume_id = ${LIVE_VOLUME_ID}`;

    return { seq: nextSeq };
  });
}

export function pruneCheckpointsInTx(sql: Sql, tabId: string, maxCheckpoints: number) {
  return Effect.gen(function* () {
    const keep = Math.max(1, maxCheckpoints);
    const pruned = yield* sql<{ id: number }>`
      SELECT id FROM app_checkpoints
      WHERE tab_id = ${tabId}
        AND id NOT IN (
          SELECT id FROM app_checkpoints
          WHERE tab_id = ${tabId}
          ORDER BY id DESC
          LIMIT ${keep}
        )`;
    if (pruned.length > 0) {
      const prunedIdsJson = JSON.stringify(pruned.map((row) => row.id));
      yield* sql`DELETE FROM app_vfs_volumes
        WHERE tab_id = ${tabId}
          AND volume_id IN (SELECT 'checkpoint:' || value FROM json_each(${prunedIdsJson}))`;
      yield* sql`DELETE FROM app_checkpoints
        WHERE tab_id = ${tabId}
          AND id IN (SELECT value FROM json_each(${prunedIdsJson}))`;
    }
    yield* gcUnreferencedContentsInTx(sql, tabId);
  });
}

/**
 * Atomically checkpoints `'live'` into `'checkpoint:<id>'` (zero-copy), replaces `'live'`
 * entries from `sourceVolumeId`, bumps live `seq`, removes `sourceVolumeId` (and any stale
 * `'staging'` volume), prunes checkpoints beyond `maxCheckpoints`, and runs blob GC.
 */
export function commitVolumeToLiveInTx(
  sql: Sql,
  {
    tabId,
    sourceVolumeId,
    expectedLiveSeq,
    label,
    codeVersion,
    dataVersion,
    codeContentJson,
    maxCheckpoints,
    now,
  }: {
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
  return Effect.gen(function* () {
    if (expectedLiveSeq !== undefined) {
      const currentSeq = yield* readLiveSeqInTx(sql, tabId);
      if (currentSeq !== expectedLiveSeq) {
        return yield* Effect.fail(
          new Error(
            `Live app files changed since the migration copy was taken (expected VFS seq ${expectedLiveSeq}, found ${currentSeq}). Discard or re-run on a fresh copy so newer live writes are not lost.`,
          ),
        );
      }
    }

    const checkpoint = yield* captureCheckpointInTx(sql, {
      tabId,
      label,
      codeVersion,
      dataVersion,
      codeContentJson,
      now,
    });

    const replaced = yield* replaceLiveFromVolumeInTx(sql, {
      tabId,
      sourceVolumeId,
      now,
      action: "write",
    });

    yield* sql`DELETE FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${sourceVolumeId}`;
    if (sourceVolumeId !== STAGING_VOLUME_ID) {
      yield* sql`DELETE FROM app_vfs_volumes
        WHERE tab_id = ${tabId} AND volume_id = ${STAGING_VOLUME_ID}`;
    }

    yield* pruneCheckpointsInTx(sql, tabId, maxCheckpoints);
    return { checkpoint, seq: replaced.seq };
  });
}

export function restoreCheckpointInTx(
  sql: Sql,
  { tabId, checkpointId, now }: { tabId: string; checkpointId: number; now: number },
) {
  return Effect.gen(function* () {
    const sourceVolumeId = checkpointVolumeId(checkpointId);
    const [exists] = yield* sql<{ volume_id: string }>`
      SELECT volume_id FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${sourceVolumeId}`;
    if (!exists) {
      return yield* Effect.fail(new Error("That checkpoint is no longer available."));
    }
    const replaced = yield* replaceLiveFromVolumeInTx(sql, {
      tabId,
      sourceVolumeId,
      now,
      action: "restore",
    });
    yield* sql`DELETE FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${STAGING_VOLUME_ID}`;
    yield* gcUnreferencedContentsInTx(sql, tabId);
    return { seq: replaced.seq };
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
    yield* sql`DELETE FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${checkpointVolumeId(checkpointId)}`;
    yield* gcUnreferencedContentsInTx(sql, tabId);
    return { ok: true as const, deletedId: deleted[0]!.id, label: deleted[0]!.label };
  });
}
