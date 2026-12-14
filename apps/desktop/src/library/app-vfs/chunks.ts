import { createHash } from "node:crypto";
import { Effect } from "effect";
import { concatChunks } from "../../capabilities/vfs/helpers.ts";
import { CHUNK_BYTES, FileError } from "../../capabilities/vfs/paths.ts";
import type { VfsLimits } from "../../capabilities/vfs/types.ts";
import type { Sql } from "./schema.ts";

export function readContentBytesInTx(sql: Sql, tabId: string, contentId: number, size: number) {
  return Effect.gen(function* () {
    const chunks = yield* sql<{ data: Uint8Array }>`
      SELECT data FROM app_vfs_chunks
      WHERE tab_id = ${tabId} AND content_id = ${contentId}
      ORDER BY idx ASC`;
    return concatChunks(
      chunks.map((c) => c.data),
      size,
    );
  });
}

export function readContentRangeInTx(
  sql: Sql,
  tabId: string,
  contentId: number,
  size: number,
  start: number,
  length: number,
) {
  return Effect.gen(function* () {
    const end = Math.min(size, start + length);
    const firstIdx = Math.floor(start / CHUNK_BYTES);
    const lastIdx = Math.floor((end - 1) / CHUNK_BYTES);
    const chunks = yield* sql<{ idx: number; data: Uint8Array }>`
      SELECT idx, data FROM app_vfs_chunks
      WHERE tab_id = ${tabId}
        AND content_id = ${contentId}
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
    return out;
  });
}

export function insertContentWithChunksInTx(
  sql: Sql,
  tabId: string,
  contentId: number,
  bytes: Uint8Array,
  sha256 = createHash("sha256").update(bytes).digest("hex"),
) {
  return Effect.gen(function* () {
    yield* sql`INSERT INTO app_vfs_contents(tab_id, id, size, sha256)
      VALUES (${tabId}, ${contentId}, ${bytes.byteLength}, ${sha256})`;
    for (let offset = 0, idx = 0; offset < bytes.byteLength; offset += CHUNK_BYTES, idx++) {
      const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + CHUNK_BYTES));
      yield* sql`INSERT INTO app_vfs_chunks(tab_id, content_id, idx, data)
        VALUES (${tabId}, ${contentId}, ${idx}, ${chunk})`;
    }
  });
}

/**
 * Stores a file's content chunks while enforcing `maxFileBytes` and the per-volume
 * `maxAppBytes` quota strictly against `(tab_id, volume_id)` so checkpoints and sibling
 * volumes never consume live quota.
 */
export function storeContentWithQuotaInTx(
  sql: Sql,
  {
    tabId,
    volumeId,
    bytes,
    path,
    limits,
    replacedContentId = null,
    allocateContentId,
  }: {
    tabId: string;
    volumeId: string;
    bytes: Uint8Array;
    path: string;
    limits: VfsLimits;
    replacedContentId?: number | null;
    allocateContentId: () => number;
  },
) {
  return Effect.gen(function* () {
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
          WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND content_id IS NOT NULL
        )`;
    let reclaimable = 0;
    if (replacedContentId !== null) {
      const [refs] = yield* sql<{ n: number }>`
        SELECT count(*) AS n
        FROM app_vfs_entries
        WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND content_id = ${replacedContentId}`;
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
    const contentId = allocateContentId();
    yield* insertContentWithChunksInTx(sql, tabId, contentId, bytes);
    return contentId;
  });
}

/**
 * Single-table blob garbage collection: removes any `app_vfs_contents` row (and its cascading
 * `app_vfs_chunks`) no longer referenced by `app_vfs_entries` (across all volumes of `tabId`)
 * or `app_vfs_revisions`.
 */
export function gcUnreferencedContentsInTx(sql: Sql, tabId: string) {
  return sql`DELETE FROM app_vfs_contents
    WHERE tab_id = ${tabId}
      AND NOT EXISTS (
        SELECT 1 FROM app_vfs_entries e
        WHERE e.tab_id = app_vfs_contents.tab_id AND e.content_id = app_vfs_contents.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM app_vfs_revisions r
        WHERE r.tab_id = app_vfs_contents.tab_id AND r.content_id = app_vfs_contents.id
      )`;
}
