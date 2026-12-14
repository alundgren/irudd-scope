import { randomUUID } from "node:crypto";
import { Effect, Exit } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import type {
  AppCheckpointSummary,
  RestoreCheckpointResult,
  RevertMatchedCodeResult,
} from "../capabilities/migrations/contract.ts";
import { MAX_APP_CHECKPOINTS_PER_TAB } from "../capabilities/migrations/contract.ts";
import { APP_CARD_ID, APP_TAB_TYPE, type CardContent } from "../canvas-records/contract.ts";
import { prototypeParts } from "../prototype/assemble.ts";
import {
  DEFAULT_DATA_VERSION,
  PROTOTYPE_CARD_TYPE,
  checkAppApiCompatibility,
  checkPrototypeContent,
  validatePrototypeRecord,
} from "../prototype/contract.ts";
import { LIVE_VOLUME_ID, STAGING_VOLUME_ID, type AppVfsStore } from "./app-vfs-store.ts";
import type { CanvasStore, CardCommittedEvent } from "./canvas-store.ts";

export const APP_MIGRATIONS_SCHEMA_VERSION = 24;

type Sql = SqliteClient.SqliteClient;
type Database = {
  sql: Sql;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

type DataStateRow = {
  data_version: number;
  last_matched_code_version: number | null;
  last_matched_code_content: string | null;
  updated_at: number;
};

type BackfillCandidateRow = {
  id: string;
  data_version: number | null;
  last_matched_code_version: number | null;
  last_matched_code_content: string | null;
};

function resolvePriorCodeForCheckpoint(
  currentVersion: number,
  currentContent: CardContent,
  currentSerialized: string,
  targetDataVersion: number,
  stateRow: DataStateRow | undefined,
): { codeVersion: number; codeContentJson: string } {
  if (prototypeParts(currentContent).meta.dataVersion === targetDataVersion) {
    return { codeVersion: currentVersion, codeContentJson: currentSerialized };
  }
  if (stateRow?.last_matched_code_content) {
    try {
      const parsed = JSON.parse(stateRow.last_matched_code_content) as CardContent;
      if (prototypeParts(parsed).meta.dataVersion === targetDataVersion) {
        return {
          codeVersion: Math.max(0, stateRow.last_matched_code_version ?? 0),
          codeContentJson: stateRow.last_matched_code_content,
        };
      }
    } catch {
      // Ignore malformed fallback.
    }
  }
  return { codeVersion: currentVersion, codeContentJson: currentSerialized };
}

function validateSavedCodeContent(
  content: CardContent,
  errorPrefix: string,
): Effect.Effect<void, Error> {
  return Effect.try({
    try: () => {
      for (const record of Object.values(content)) {
        validatePrototypeRecord(record);
      }
      const problems = checkPrototypeContent(content);
      if (problems.length > 0) {
        throw new Error(`${errorPrefix}: ${problems.join(" ")}`);
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error(errorPrefix)),
  });
}

/**
 * Seeds `app_data_state` inside an app-tab creation or promotion transaction so new and
 * promoted apps start with `last_matched_code_content` populated atomically.
 */
export function initAppDataStateInTx(
  sql: Sql,
  {
    tabId,
    content,
    serializedContent,
    now,
  }: { tabId: string; content: CardContent; serializedContent: string; now: number },
) {
  const parts = prototypeParts(content);
  const initialDataVersion = parts.meta.dataVersion;
  const supported = checkAppApiCompatibility(parts.meta.api) === "supported";
  return sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
    VALUES (${tabId}, ${initialDataVersion}, ${supported ? 0 : null}, ${supported ? serializedContent : null}, ${now})`;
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

      yield* sql`CREATE INDEX IF NOT EXISTS app_checkpoints_tab_idx
        ON app_checkpoints(tab_id, id DESC)`;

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
    private readonly canvases: CanvasStore,
  ) {}

  async initialize(): Promise<void> {
    await this.database.run(createAppMigrationTables(this.database.sql));
    await this.ensureBackfilled();
  }

  /**
   * Idempotent startup backfill for pre-existing or upgraded databases (including trashed tabs
   * and stale pre-refactor rows) whose live card's `dataVersion` matches `data_version`.
   */
  ensureBackfilled(): Promise<void> {
    const { sql, run } = this.database;
    const canvases = this.canvases;
    const now = Date.now();
    return run(
      sql.withTransaction(
        Effect.gen(function* () {
          const candidates = yield* sql<BackfillCandidateRow>`
            SELECT lt.id, ads.data_version, ads.last_matched_code_version, ads.last_matched_code_content
            FROM live_tabs lt
            LEFT JOIN app_data_state ads ON ads.tab_id = lt.id
            WHERE lt.document IS NOT NULL
              AND json_extract(lt.document, '$.type') = ${APP_TAB_TYPE}`;
          for (const row of candidates) {
            const cardExit = yield* Effect.exit(canvases.readCardInTx(sql, row.id, APP_CARD_ID));
            if (Exit.isFailure(cardExit)) continue;
            const card = cardExit.value;
            if (!card || card.type !== PROTOTYPE_CARD_TYPE) continue;
            let parts: ReturnType<typeof prototypeParts>;
            try {
              parts = prototypeParts(card.content);
            } catch {
              continue;
            }
            if (checkAppApiCompatibility(parts.meta.api) !== "supported") continue;
            const hostDataVersion = row.data_version ?? DEFAULT_DATA_VERSION;
            if (parts.meta.dataVersion !== hostDataVersion) continue;
            if (
              row.data_version !== null &&
              row.last_matched_code_content === card.serializedContent &&
              row.last_matched_code_version === card.version
            ) {
              continue;
            }
            yield* sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
              VALUES (${row.id}, ${hostDataVersion}, ${card.version}, ${card.serializedContent}, ${now})
              ON CONFLICT(tab_id) DO UPDATE SET
                last_matched_code_version = excluded.last_matched_code_version,
                last_matched_code_content = excluded.last_matched_code_content,
                updated_at = excluded.updated_at`;
          }
        }),
      ),
    );
  }

  /**
   * In-transaction hook invoked by `CanvasStore` when a card commits. Keeps
   * `app_data_state.last_matched_code_content` synchronized atomically whenever an app card's
   * `dataVersion` matches the host `data_version` and the serialized content changed.
   */
  syncMatchedCodeInTx(sql: Sql, event: CardCommittedEvent): Effect.Effect<void, unknown> {
    return Effect.gen(function* () {
      if (
        event.tabType !== APP_TAB_TYPE ||
        event.cardType !== PROTOTYPE_CARD_TYPE ||
        event.cardId !== APP_CARD_ID
      ) {
        return;
      }
      const parts = prototypeParts(event.content);
      if (checkAppApiCompatibility(parts.meta.api) !== "supported") return;
      const [existing] = yield* sql<{
        data_version: number;
        last_matched_code_content: string | null;
      }>`SELECT data_version, last_matched_code_content
        FROM app_data_state
        WHERE tab_id = ${event.tabId}`;
      const hostDataVersion = existing?.data_version ?? DEFAULT_DATA_VERSION;
      if (parts.meta.dataVersion !== hostDataVersion) return;
      if (existing && existing.last_matched_code_content === event.serializedContent) return;
      yield* sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
        VALUES (${event.tabId}, ${hostDataVersion}, ${event.version}, ${event.serializedContent}, ${event.now})
        ON CONFLICT(tab_id) DO UPDATE SET
          last_matched_code_version = excluded.last_matched_code_version,
          last_matched_code_content = excluded.last_matched_code_content,
          updated_at = excluded.updated_at`;
    });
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

  listCheckpoints(tabId: string): Promise<AppCheckpointSummary[]> {
    return this.appVfs.listCheckpoints(tabId);
  }

  /**
   * Atomically captures `(dataVersion, vfsSeq)` and zero-copy clones `'live'` into
   * `targetVolumeId` in one SQLite transaction.
   */
  cloneLiveToVolume<M = unknown>(
    tabId: string,
    targetVolumeId: string,
    options: {
      buildMetadata?: (info: { vfsSeq: number; dataVersion: number; now: number }) => M;
    } = {},
  ): Promise<{ vfsSeq: number; dataVersion: number; entryCount: number; metadata: M | null }> {
    const appVfs = this.appVfs;
    const now = Date.now();
    return appVfs.withExclusiveTransaction(tabId, (sql) =>
      Effect.gen(function* () {
        const [tabRow] = yield* sql<{ id: string }>`
          SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
        if (!tabRow) {
          return yield* Effect.fail(new Error("This app tab is no longer open."));
        }
        const [stateRow] = yield* sql<{ data_version: number }>`
          SELECT data_version FROM app_data_state WHERE tab_id = ${tabId}`;
        const dataVersion = stateRow?.data_version ?? DEFAULT_DATA_VERSION;
        const vfsSeq = yield* appVfs.readLiveSeqInTx(sql, tabId);
        const metadata = options.buildMetadata
          ? options.buildMetadata({ vfsSeq, dataVersion, now })
          : null;
        const cloned = yield* appVfs.cloneVolumeInTx(sql, tabId, LIVE_VOLUME_ID, targetVolumeId, {
          now,
          metadata,
        });
        return {
          vfsSeq,
          dataVersion,
          entryCount: cloned.entryCount,
          metadata,
        };
      }),
    );
  }

  /**
   * Atomically verifies `data_version`, live VFS `seq`, and card revision, snapshots the prior
   * live VFS + matching code revision into a zero-copy paired checkpoint volume, swaps `'live'`
   * entries from `sourceVolumeId`, bumps `app_data_state.data_version`, deletes `sourceVolumeId`,
   * prunes checkpoints beyond `maxCheckpoints`, and runs single-table blob GC.
   */
  commitVolumeWithCheckpoint({
    tabId,
    sourceVolumeId,
    expectedDataVersion,
    expectedVfsSeq,
    expectedCardVersion,
    targetDataVersion,
    label,
    maxCheckpoints = MAX_APP_CHECKPOINTS_PER_TAB,
  }: {
    tabId: string;
    sourceVolumeId: string;
    expectedDataVersion: number;
    expectedVfsSeq: number;
    expectedCardVersion?: number;
    targetDataVersion: number;
    label: string;
    maxCheckpoints?: number;
  }): Promise<{ checkpoint: AppCheckpointSummary; seq: number }> {
    const appVfs = this.appVfs;
    const canvases = this.canvases;
    const now = Date.now();
    return appVfs.withExclusiveTransaction(tabId, (sql, markReset) =>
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

        const card = yield* canvases.readCardInTx(sql, tabId, APP_CARD_ID);
        if (!card) {
          return yield* Effect.fail(new Error("This app card is no longer available."));
        }
        if (expectedCardVersion !== undefined && card.version !== expectedCardVersion) {
          return yield* Effect.fail(
            new Error(
              `App code changed while the migration was running (expected revision ${expectedCardVersion}, found ${card.version}). Re-run the migration against the updated code.`,
            ),
          );
        }

        const priorCode = resolvePriorCodeForCheckpoint(
          card.version,
          card.content,
          card.serializedContent,
          currentDataVersion,
          stateRow,
        );
        const committed = yield* appVfs.commitVolumeToLiveInTx(sql, {
          tabId,
          sourceVolumeId,
          expectedLiveSeq: expectedVfsSeq,
          label,
          codeVersion: priorCode.codeVersion,
          dataVersion: currentDataVersion,
          codeContentJson: priorCode.codeContentJson,
          maxCheckpoints,
          now,
        });
        markReset(committed.seq);

        yield* sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
          VALUES (${tabId}, ${targetDataVersion}, ${card.version}, ${card.serializedContent}, ${now})
          ON CONFLICT(tab_id) DO UPDATE SET
            data_version = excluded.data_version,
            last_matched_code_version = excluded.last_matched_code_version,
            last_matched_code_content = excluded.last_matched_code_content,
            updated_at = excluded.updated_at`;

        return committed;
      }),
    );
  }

  /**
   * Atomically restores a paired checkpoint: zero-copy clones `'checkpoint:<id>'` back into
   * `'live'` (leaving the checkpoint volume intact), commits a new card revision restoring the
   * checkpoint's code content (if changed), updates `app_data_state.data_version`, and runs GC.
   */
  async restoreCheckpoint({
    tabId,
    checkpointId,
  }: {
    tabId: string;
    checkpointId: number;
  }): Promise<RestoreCheckpointResult> {
    const appVfs = this.appVfs;
    const canvases = this.canvases;
    const now = Date.now();
    try {
      const restored = await appVfs.withExclusiveTransaction(tabId, (sql, markReset) =>
        Effect.gen(function* () {
          const [tabRow] = yield* sql<{ id: string }>`
            SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
          if (!tabRow) {
            return yield* Effect.fail(new Error("This app tab is no longer open."));
          }

          const stored = yield* appVfs.readCheckpointInTx(sql, tabId, checkpointId);
          if (!stored) {
            return yield* Effect.fail(new Error("That checkpoint is no longer available."));
          }

          const targetCodeContent = JSON.parse(stored.codeContentJson) as CardContent;
          yield* validateSavedCodeContent(targetCodeContent, "Checkpoint code is invalid");

          const restoredVfs = yield* appVfs.restoreCheckpointInTx(sql, {
            tabId,
            checkpointId,
            now,
          });
          markReset(restoredVfs.seq);

          const replaced = yield* canvases.replaceCardContentInTx(sql, {
            tabId,
            cardId: APP_CARD_ID,
            targetContent: targetCodeContent,
            requestId: `checkpoint-restore-${stored.summary.id}-${randomUUID().slice(0, 8)}`,
            label: `Restore checkpoint: ${stored.summary.label}`.slice(0, 160),
            actor: "person",
            now,
          });

          yield* sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
            VALUES (${tabId}, ${stored.summary.dataVersion}, ${replaced.version}, ${stored.codeContentJson}, ${now})
            ON CONFLICT(tab_id) DO UPDATE SET
              data_version = excluded.data_version,
              last_matched_code_version = excluded.last_matched_code_version,
              last_matched_code_content = excluded.last_matched_code_content,
              updated_at = excluded.updated_at`;

          return {
            checkpoint: stored.summary,
            dataVersion: stored.summary.dataVersion,
            cardVersion: replaced.version,
            codeChanged: replaced.changed,
          };
        }),
      );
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
  }

  /**
   * Restores the saved `last_matched_code_content` that matches the live `data_version`
   * without mutating any live VFS files, revisions, or `data_version`.
   */
  async revertToMatchedCode({ tabId }: { tabId: string }): Promise<RevertMatchedCodeResult> {
    const appVfs = this.appVfs;
    const canvases = this.canvases;
    const now = Date.now();
    try {
      const reverted = await appVfs.withExclusiveTransaction(tabId, (sql) =>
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

          const targetCodeContent = JSON.parse(stateRow.last_matched_code_content) as CardContent;
          yield* validateSavedCodeContent(targetCodeContent, "Saved code revision is invalid");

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

          const replaced = yield* canvases.replaceCardContentInTx(sql, {
            tabId,
            cardId: APP_CARD_ID,
            targetContent: targetCodeContent,
            requestId: `revert-matched-code-v${hostDataVersion}-${randomUUID().slice(0, 8)}`,
            label: `Stay on previous version (data v${hostDataVersion})`,
            actor: "person",
            now,
          });

          yield* sql`UPDATE app_data_state
            SET last_matched_code_version = ${replaced.version},
                updated_at = ${now}
            WHERE tab_id = ${tabId}`;
          yield* appVfs.deleteVolumeInTx(sql, tabId, STAGING_VOLUME_ID);

          return {
            dataVersion: hostDataVersion,
            cardVersion: replaced.version,
            codeChanged: replaced.changed,
          };
        }),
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
  }

  /**
   * Deletes one checkpoint and its `'checkpoint:<id>'` volume, immediately garbage-collecting
   * any content chunks no longer referenced by remaining volumes or revisions.
   */
  async deleteCheckpoint({
    tabId,
    checkpointId,
  }: {
    tabId: string;
    checkpointId: number;
  }): Promise<
    | { readonly ok: true; readonly deletedId: number; readonly label: string }
    | { readonly ok: false; readonly error: string }
  > {
    const appVfs = this.appVfs;
    try {
      return await appVfs.withExclusiveTransaction(tabId, (sql) =>
        Effect.gen(function* () {
          const [tabRow] = yield* sql<{ id: string }>`
            SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
          if (!tabRow) {
            return yield* Effect.fail(new Error("This app tab is no longer open."));
          }
          return yield* appVfs.deleteCheckpointInTx(sql, tabId, checkpointId);
        }),
      );
    } catch (failure) {
      return {
        ok: false as const,
        error: failure instanceof Error ? failure.message : "Could not delete checkpoint.",
      };
    }
  }
}
