import { createHash, randomInt } from "node:crypto";
import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import { decode, type LiveEvent } from "@irudd-scope/protocol";
import {
  APP_TAB_TYPE,
  BoardCard,
  CANVAS_TAB_TYPE,
  MAX_BOARD_CARDS,
  MAX_CANVAS_BLOB_BYTES,
  MAX_CARD_BYTES,
  MAX_HISTORY_BYTES,
  MAX_HISTORY_ENTRIES,
  targetScope,
  type CanvasActor,
  type CanvasBlobData,
  type CanvasBlobInfo,
  type CanvasChange,
  type CanvasHistoryState,
  type CanvasImageMime,
  type CanvasOp,
  type CanvasSnapshot,
  type CanvasStep,
  type CanvasTarget,
  type CanvasWriteResult,
  type CanvasWritten,
  type CardContent,
  type KeptField,
  type RecordValue,
} from "../canvas-records/contract.ts";
import {
  ChangeError,
  applyOps,
  guardedInverse,
  historyStacks,
  overlap,
  resolveRefs,
  touches,
  type HistoryRow,
} from "../canvas-records/changes.ts";
import { findCardType } from "../plugins/registry.ts";
import { releaseUnusedTabBlobs } from "./blob-references.ts";
import { validateImageBytes } from "./image-validation.ts";

export type BoardTurnUndoResult =
  | {
      readonly ok: true;
      readonly entries: readonly {
        readonly target: CanvasTarget;
        readonly result: CanvasWritten;
      }[];
    }
  | {
      readonly ok: false;
      readonly code: "empty" | "missing" | "invalid";
      readonly message: string;
    };

export type CardCommittedEvent = {
  readonly tabId: string;
  readonly tabType: string;
  readonly cardId: string;
  readonly cardType: string;
  readonly version: number;
  readonly content: CardContent;
  readonly serializedContent: string;
  readonly now: number;
};

type Database = {
  sql: SqliteClient.SqliteClient;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  mutate: <A, E>(effect: Effect.Effect<A, E>, events: (result: A) => LiveEvent[]) => Promise<A>;
  onCardCommittedInTx?: (sql: Sql, event: CardCommittedEvent) => Effect.Effect<void, unknown>;
};
type Sql = SqliteClient.SqliteClient;
type Target = { content: CardContent; version: number; type?: string };
type Planned =
  | Extract<CanvasWriteResult, { ok: false }>
  | {
      commit: Commit;
      refs: Record<string, string>;
      replayedOver: number[];
      kept: CanvasWritten["kept"];
      warnings?: string[];
    };

/** Runs code that throws ChangeError as a typed failure, so the transaction rolls back. */
const attempt = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (error) =>
      error instanceof ChangeError
        ? error
        : new ChangeError(error instanceof Error ? error.message : "The change is not valid."),
  });
type Commit = {
  tabId: string;
  target: CanvasTarget;
  requestId: string;
  hash: string;
  actor: CanvasActor;
  kind: HistoryRow["kind"];
  undoes: number | null;
  turnId: string | null;
  label: string;
  ops: CanvasOp[];
};

export const CANVAS_SCHEMA_VERSION = 19;
export const CANVAS_TAB_FK_SCHEMA_VERSION = 25;
export const CANVAS_BLOBS_SCHEMA_VERSION = 27;
const BLOB_STAGING_MS = 5 * 60_000;
const MAX_IMAGE_DIMENSION = 16_384;
const BLOB_ID_PATTERN = /[a-f0-9]{64}/g;
const ID_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const refused = (code: Extract<CanvasWriteResult, { ok: false }>["code"], message: string) =>
  ({ ok: false, code, message }) as const;

function validateCanvasImage(bytes: Uint8Array, mime: CanvasImageMime): { w: number; h: number } {
  try {
    const { width, height } = validateImageBytes(bytes, mime, {
      maxBytes: MAX_CANVAS_BLOB_BYTES,
      maxDimension: MAX_IMAGE_DIMENSION,
    });
    return { w: width, h: height };
  } catch (error) {
    throw new ChangeError(error instanceof Error ? error.message : "Image is not valid.");
  }
}

function stableHash(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
          : item,
      ),
    )
    .digest("hex");
}

/** Creates the canvas tables. Every row goes away with its tab. */
export function createCanvasTables(sql: Sql) {
  return sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_boards (tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE, version INTEGER NOT NULL CHECK(version >= 0), document TEXT NOT NULL CHECK(json_valid(document))) STRICT`;
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_cards (tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, card_id TEXT NOT NULL, type TEXT NOT NULL, type_version INTEGER NOT NULL, version INTEGER NOT NULL CHECK(version >= 0), content TEXT NOT NULL CHECK(json_valid(content)), deleted_at INTEGER, PRIMARY KEY(tab_id, card_id)) STRICT`;
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_history (tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, scope TEXT NOT NULL, seq INTEGER NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, actor TEXT NOT NULL CHECK(actor IN ('person', 'agent')), kind TEXT NOT NULL CHECK(kind IN ('do', 'undo', 'redo')), undoes INTEGER, turn_id TEXT, label TEXT NOT NULL, ops TEXT NOT NULL CHECK(json_valid(ops)), inverse TEXT NOT NULL CHECK(json_valid(inverse)), result TEXT NOT NULL CHECK(json_valid(result)), bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(tab_id, scope, seq), UNIQUE(tab_id, request_id)) STRICT`;
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_ids (id TEXT PRIMARY KEY, tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, scope TEXT) STRICT`;
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_requests (tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL CHECK(json_valid(result)), created_at INTEGER NOT NULL, PRIMARY KEY(tab_id, request_id)) STRICT`;
      yield* sql`CREATE INDEX IF NOT EXISTS canvas_ids_tab ON canvas_ids(tab_id)`;
      const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      if (user_version < CANVAS_SCHEMA_VERSION)
        yield* sql`PRAGMA user_version = ${sql.literal(String(CANVAS_SCHEMA_VERSION))}`;
    }),
  );
}

/** Makes IDs that no other row in scope.db has used, and records them for the tab. */
/** How long a change's receipt answers retries of its request ID. */
const RECEIPT_DAYS = 30;

export function newIds(sql: Sql, tabId: string, count: number) {
  return Effect.gen(function* () {
    const ids: string[] = [];
    while (ids.length < count) {
      const id = Array.from({ length: 8 }, () => ID_CHARACTERS[randomInt(36)]).join("");
      const rows =
        yield* sql`INSERT INTO canvas_ids(id, tab_id) VALUES (${id}, ${tabId}) ON CONFLICT(id) DO NOTHING RETURNING id`;
      if (rows.length) ids.push(id);
    }
    return ids;
  });
}

type TabMeta = {
  type?: string;
  title?: string;
};

function resolveCanvasTab(sql: Sql, tabId: string) {
  return Effect.gen(function* () {
    const [row] = yield* sql<{
      document: string | null;
    }>`SELECT document FROM live_tabs WHERE id = ${tabId}`;
    const tab = row?.document ? (JSON.parse(row.document) as TabMeta) : null;
    if (tab?.type !== CANVAS_TAB_TYPE && tab?.type !== APP_TAB_TYPE) return null;
    if (tab.type === CANVAS_TAB_TYPE) {
      yield* sql`INSERT INTO canvas_boards(tab_id, version, document) VALUES (${tabId}, 0, '{}') ON CONFLICT(tab_id) DO NOTHING`;
    }
    return tab;
  });
}

function readTarget(sql: Sql, tabId: string, target: CanvasTarget) {
  return Effect.gen(function* () {
    if ("board" in target) {
      const [row] = yield* sql<{
        version: number;
        document: string;
      }>`SELECT version, document FROM canvas_boards WHERE tab_id = ${tabId}`;
      return row && ({ content: JSON.parse(row.document), version: row.version } as Target);
    }
    const [row] = yield* sql<{
      version: number;
      content: string;
      type: string;
    }>`SELECT version, content, type FROM canvas_cards WHERE tab_id = ${tabId} AND card_id = ${target.card} AND deleted_at IS NULL`;
    return (
      row && ({ content: JSON.parse(row.content), version: row.version, type: row.type } as Target)
    );
  });
}

function validateBoard(before: CardContent, after: CardContent) {
  const records = Object.entries(after);
  if (records.length > MAX_BOARD_CARDS)
    throw new ChangeError(`A canvas holds at most ${MAX_BOARD_CARDS} cards.`);
  for (const [id, record] of records) {
    const card = decode(BoardCard, record);
    if (!before[id] && !findCardType(card.type))
      throw new ChangeError(`Scope has no ${card.type} card type.`);
    if (before[id] && before[id].type !== card.type)
      throw new ChangeError("A card keeps its type.");
  }
}

function validateCard(after: CardContent, type: string) {
  const contract = findCardType(type);
  if (!contract) throw new ChangeError("This card needs a newer Scope to change it.");
  const records = Object.values(after);
  if (records.length > contract.limits.records)
    throw new ChangeError(`A card holds at most ${contract.limits.records} records.`);
  if (Buffer.byteLength(JSON.stringify(after)) > MAX_CARD_BYTES)
    throw new ChangeError("A card holds at most 2 MiB.");
  for (const record of records) contract.validate(record);
  const problems = contract.check(after);
  if (problems.length) throw new ChangeError(problems.join(" "));
}

function validate(target: CanvasTarget, before: CardContent, after: CardContent, type?: string) {
  if ("board" in target) validateBoard(before, after);
  else validateCard(after, type ?? "");
}

/**
 * New IDs must come from main: a `$` name in this change, or an ID main reserved for the tab.
 * The first record that uses an ID claims it for its scope, so one ID never names two records;
 * a later put in the same scope, such as an undone delete, brings back that same record.
 */
function claimNewIds(
  sql: Sql,
  tabId: string,
  scope: string,
  before: CardContent,
  ops: readonly CanvasOp[],
) {
  return Effect.gen(function* () {
    const fresh = [
      ...new Set(ops.filter((op) => op.op === "put" && !before[op.id]).map((op) => op.id)),
    ];
    if (!fresh.length) return;
    const known = yield* sql<{
      id: string;
      scope: string | null;
    }>`SELECT id, scope FROM canvas_ids WHERE tab_id = ${tabId} AND ${sql.in("id", fresh)}`;
    if (known.length !== fresh.length)
      return yield* Effect.fail(
        new ChangeError("Create new records with a $ name; Scope picks their IDs."),
      );
    const taken = known.find((row) => row.scope !== null && row.scope !== scope);
    if (taken)
      return yield* Effect.fail(new ChangeError(`${taken.id} already names another record.`));
    yield* sql`UPDATE canvas_ids SET scope = ${scope} WHERE tab_id = ${tabId} AND scope IS NULL AND ${sql.in("id", fresh)}`;
  });
}

function computeContentDiffOps(current: CardContent, target: CardContent): CanvasOp[] {
  const ops: CanvasOp[] = [];
  for (const id of Object.keys(current)) {
    if (!(id in target)) ops.push({ op: "del", id });
  }
  for (const [id, value] of Object.entries(target)) {
    if (!(id in current) || JSON.stringify(current[id]) !== JSON.stringify(value)) {
      ops.push({ op: "put", id, value: value as RecordValue });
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

function saveTarget(sql: Sql, commit: Commit, before: Target, after: CardContent, now: number) {
  return Effect.gen(function* () {
    const version = before.version + 1;
    const content = JSON.stringify(after);
    if ("board" in commit.target) {
      yield* sql`UPDATE canvas_boards SET version = ${version}, document = ${content} WHERE tab_id = ${commit.tabId}`;
      for (const id of Object.keys(after))
        if (!before.content[id]) {
          const card = decode(BoardCard, after[id]);
          const contract = findCardType(card.type)!;
          yield* sql`INSERT INTO canvas_cards(tab_id, card_id, type, type_version, version, content) VALUES (${commit.tabId}, ${id}, ${card.type}, ${contract.version}, 0, ${JSON.stringify(contract.empty())}) ON CONFLICT(tab_id, card_id) DO UPDATE SET deleted_at = NULL`;
        }
      for (const id of Object.keys(before.content))
        if (!after[id])
          yield* sql`UPDATE canvas_cards SET deleted_at = ${now} WHERE tab_id = ${commit.tabId} AND card_id = ${id}`;
    } else
      yield* sql`UPDATE canvas_cards SET version = ${version}, content = ${content} WHERE tab_id = ${commit.tabId} AND card_id = ${commit.target.card}`;
    return { version, serializedContent: content };
  });
}

/** Creates the canvas blob ownership table and advances schema version to 27. */
export function createCanvasBlobsTable(sql: Sql) {
  return sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_blobs (
        tab_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        blob_id TEXT NOT NULL,
        mime TEXT NOT NULL,
        width INTEGER NOT NULL CHECK(width > 0),
        height INTEGER NOT NULL CHECK(height > 0),
        created_at INTEGER NOT NULL,
        PRIMARY KEY(tab_id, card_id, blob_id),
        FOREIGN KEY(tab_id, card_id) REFERENCES canvas_cards(tab_id, card_id) ON DELETE CASCADE,
        FOREIGN KEY(tab_id, blob_id) REFERENCES tab_blobs(tab_id, blob_id) ON DELETE CASCADE
      ) STRICT`;
      yield* sql`CREATE INDEX IF NOT EXISTS canvas_blobs_tab_blob ON canvas_blobs(tab_id, blob_id)`;
      const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      if (user_version < CANVAS_BLOBS_SCHEMA_VERSION)
        yield* sql`PRAGMA user_version = ${sql.literal(String(CANVAS_BLOBS_SCHEMA_VERSION))}`;
    }),
  );
}

function collectBlobIds(texts: readonly string[]): Set<string> {
  const refs = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(BLOB_ID_PATTERN)) refs.add(match[0]);
  }
  return refs;
}

function sweepCardBlobs(sql: Sql, tabId: string, cardId: string, now: number) {
  return Effect.gen(function* () {
    const candidates = yield* sql<{
      blob_id: string;
    }>`SELECT blob_id FROM canvas_blobs WHERE tab_id = ${tabId} AND card_id = ${cardId} AND created_at <= ${now - BLOB_STAGING_MS}`;
    if (!candidates.length) return 0;
    const [card] = yield* sql<{
      content: string;
    }>`SELECT content FROM canvas_cards WHERE tab_id = ${tabId} AND card_id = ${cardId}`;
    const history = yield* sql<{
      ops: string;
      inverse: string;
    }>`SELECT ops, inverse FROM canvas_history WHERE tab_id = ${tabId} AND scope = ${cardId}`;
    const live = collectBlobIds([
      ...(card ? [card.content] : []),
      ...history.flatMap((row) => [row.ops, row.inverse]),
    ]);
    const dead = candidates.map((row) => row.blob_id).filter((id) => !live.has(id));
    if (!dead.length) return 0;
    yield* sql`DELETE FROM canvas_blobs WHERE tab_id = ${tabId} AND card_id = ${cardId} AND ${sql.in("blob_id", dead)}`;
    yield* releaseUnusedTabBlobs(sql, now, tabId);
    return dead.length;
  });
}

/** Sweeps unreferenced canvas blobs older than the staging window across all cards. */
export function sweepExpiredCanvasBlobs(sql: Sql, now: number) {
  return Effect.gen(function* () {
    const pairs = yield* sql<{
      tab_id: string;
      card_id: string;
    }>`SELECT DISTINCT tab_id, card_id FROM canvas_blobs WHERE created_at <= ${now - BLOB_STAGING_MS}`;
    for (const pair of pairs) {
      yield* sweepCardBlobs(sql, pair.tab_id, pair.card_id, now);
    }
  });
}

/** Keeps the newest steps per scope and removes deleted cards whose delete step is gone. */
function trimHistory(sql: Sql, tabId: string, scope: string, now: number) {
  return Effect.gen(function* () {
    const rows = yield* sql<{
      seq: number;
      bytes: number;
    }>`SELECT seq, bytes FROM canvas_history WHERE tab_id = ${tabId} AND scope = ${scope} ORDER BY seq DESC`;
    let total = 0;
    const cut = rows.findIndex((row, index) => {
      total += row.bytes;
      return index >= MAX_HISTORY_ENTRIES || total > MAX_HISTORY_BYTES;
    });
    if (cut < 0) {
      if (scope !== "") yield* sweepCardBlobs(sql, tabId, scope, now);
      return;
    }
    const trimmed = yield* sql<{
      turn_id: string | null;
    }>`DELETE FROM canvas_history WHERE tab_id = ${tabId} AND scope = ${scope} AND seq <= ${rows[cut].seq} RETURNING turn_id`;
    // A chat turn is undone whole or not at all, so its newer changes go with its trimmed ones.
    const turns = [...new Set(trimmed.flatMap((row) => (row.turn_id ? [row.turn_id] : [])))];
    if (turns.length)
      yield* sql`DELETE FROM canvas_history WHERE tab_id = ${tabId} AND scope = ${scope} AND ${sql.in("turn_id", turns)}`;
    if (scope !== "") {
      yield* sweepCardBlobs(sql, tabId, scope, now);
      return;
    }
    const gone = yield* sql<{
      card_id: string;
    }>`DELETE FROM canvas_cards WHERE tab_id = ${tabId} AND deleted_at IS NOT NULL AND deleted_at < coalesce((SELECT min(created_at) FROM canvas_history WHERE tab_id = ${tabId} AND scope = ''), 9223372036854775807) RETURNING card_id`;
    if (gone.length) {
      yield* sql`DELETE FROM canvas_history WHERE tab_id = ${tabId} AND ${sql.in(
        "scope",
        gone.map((row) => row.card_id),
      )}`;
      yield* releaseUnusedTabBlobs(sql, now, tabId);
    }
  });
}

function receipt(sql: Sql, tabId: string, requestId: string, hash: string) {
  return Effect.map(
    sql<{
      request_hash: string;
      result: string;
    }>`SELECT request_hash, result FROM canvas_requests WHERE tab_id = ${tabId} AND request_id = ${requestId}`,
    ([row]): CanvasWriteResult | undefined =>
      row &&
      (row.request_hash === hash
        ? (JSON.parse(row.result) as CanvasWritten)
        : refused("invalid", "This requestId was already used for a different change.")),
  );
}

function record(sql: Sql, commit: Commit, inverse: CanvasOp[], result: CanvasWritten, now: number) {
  const ops = JSON.stringify(commit.ops);
  const inverseText = JSON.stringify(inverse);
  const bytes = Buffer.byteLength(ops) + Buffer.byteLength(inverseText);
  return Effect.gen(function* () {
    // Receipts outlive trimmed history, so a late retry gets its answer instead of running again.
    yield* sql`INSERT INTO canvas_requests(tab_id, request_id, request_hash, result, created_at) VALUES (${commit.tabId}, ${commit.requestId}, ${commit.hash}, ${JSON.stringify(result)}, ${now})`;
    yield* sql`DELETE FROM canvas_requests WHERE tab_id = ${commit.tabId} AND created_at < ${now - RECEIPT_DAYS * 86_400_000}`;
    yield* sql`INSERT INTO canvas_history(tab_id, scope, seq, request_id, request_hash, actor, kind, undoes, turn_id, label, ops, inverse, result, bytes, created_at)
    VALUES (${commit.tabId}, ${targetScope(commit.target)}, ${result.version}, ${commit.requestId}, ${commit.hash}, ${commit.actor}, ${commit.kind}, ${commit.undoes}, ${commit.turnId}, ${commit.label}, ${ops}, ${inverseText}, ${JSON.stringify(result)}, ${bytes}, ${now})`;
  });
}

/** Finds the fields a stale write would overwrite. Writes that touch other fields replay. */
function staleCheck(
  sql: Sql,
  tabId: string,
  target: CanvasTarget,
  base: number,
  current: Target,
  ops: CanvasOp[],
) {
  return Effect.gen(function* () {
    if (base > current.version)
      return yield* Effect.fail(new ChangeError(`Version ${base} does not exist yet.`));
    if (base === current.version) return { replayedOver: [] as number[] };
    const newer = yield* sql<{
      seq: number;
      ops: string;
    }>`SELECT seq, ops FROM canvas_history WHERE tab_id = ${tabId} AND scope = ${targetScope(target)} AND seq > ${base} ORDER BY seq`;
    if (newer.length !== current.version - base)
      return { stale: `Version ${base} is too old to compare. Read the content again.` };
    const changed = newer.flatMap((row) => touches(JSON.parse(row.ops)));
    const clash = overlap(changed, touches(ops));
    if (!clash) return { replayedOver: newer.map((row) => row.seq) };
    const now = current.content[clash.id];
    const value = clash.field === "*" ? now : now?.[clash.field];
    const shown = value === undefined ? "removed" : JSON.stringify(value).slice(0, 200);
    return {
      conflict: `${clash.id}${clash.field === "*" ? "" : `.${clash.field}`} changed since ${base}; it is now ${shown}.`,
    };
  });
}

export class CanvasStore {
  constructor(private readonly database: Database) {}

  initialize(): Promise<void> {
    return this.database.run(createCanvasTables(this.database.sql));
  }

  initializeBlobs(): Promise<void> {
    return this.database.run(createCanvasBlobsTable(this.database.sql));
  }

  /** Stores a validated image blob in SQLite and links it to a live canvas card. */
  async storeBlob(
    tabId: string,
    cardId: string,
    bytes: Uint8Array,
    mime: CanvasImageMime,
    now = Date.now(),
  ): Promise<CanvasBlobInfo> {
    const { w, h } = validateCanvasImage(bytes, mime);
    const blobId = createHash("sha256").update(bytes).digest("hex");
    const { sql, mutate } = this.database;
    return mutate(
      sql.withTransaction(
        Effect.gen(function* () {
          const [card] = yield* sql<{
            card_id: string;
          }>`SELECT card_id FROM canvas_cards WHERE tab_id = ${tabId} AND card_id = ${cardId} AND deleted_at IS NULL`;
          if (!card) return yield* Effect.fail(new ChangeError("This card is gone."));
          yield* sql`INSERT INTO blobs(id, content) VALUES (${blobId}, ${bytes}) ON CONFLICT(id) DO NOTHING`;
          yield* sql`INSERT INTO tab_blobs(tab_id, blob_id, staged_until) VALUES (${tabId}, ${blobId}, 0) ON CONFLICT(tab_id, blob_id) DO NOTHING`;
          yield* sql`INSERT INTO canvas_blobs(tab_id, card_id, blob_id, mime, width, height, created_at)
            VALUES (${tabId}, ${cardId}, ${blobId}, ${mime}, ${w}, ${h}, ${now})
            ON CONFLICT(tab_id, card_id, blob_id) DO UPDATE SET created_at = excluded.created_at`;
          return { blobId, mime, w, h } satisfies CanvasBlobInfo;
        }),
      ),
      () => [],
    );
  }

  /** Reads an image blob owned by a live canvas card, or null if missing. */
  async readBlob(tabId: string, cardId: string, blobId: string): Promise<CanvasBlobData | null> {
    const { sql, run } = this.database;
    const [row] = await run(
      sql<{
        content: Uint8Array;
        mime: string;
        width: number;
        height: number;
      }>`SELECT blobs.content, canvas_blobs.mime, canvas_blobs.width, canvas_blobs.height
        FROM canvas_blobs
        JOIN blobs ON blobs.id = canvas_blobs.blob_id
        JOIN canvas_cards ON canvas_cards.tab_id = canvas_blobs.tab_id AND canvas_cards.card_id = canvas_blobs.card_id
        WHERE canvas_blobs.tab_id = ${tabId}
          AND canvas_blobs.card_id = ${cardId}
          AND canvas_blobs.blob_id = ${blobId}
          AND canvas_cards.deleted_at IS NULL`,
    );
    if (!row) return null;
    return {
      bytes: new Uint8Array(row.content),
      mime: row.mime as CanvasImageMime,
      w: row.width,
      h: row.height,
    };
  }

  /** Reclaims unreferenced card blobs older than the staging window. */
  reclaimCardBlobs(tabId: string, cardId: string, now = Date.now()): Promise<number> {
    const { sql, mutate } = this.database;
    return mutate(sql.withTransaction(sweepCardBlobs(sql, tabId, cardId, now)), () => []);
  }

  /**
   * Schema 25 migration: rebuilds `canvas_cards`, `canvas_history`, and `canvas_requests`
   * to reference `live_tabs(id) ON DELETE CASCADE` instead of `canvas_boards(tab_id)`,
   * and drops any synthetic `canvas_boards` rows belonging to `app` tabs.
   */
  async migrateForeignKeys(): Promise<void> {
    const { sql, run } = this.database;
    const [{ user_version }] = await run(sql<{ user_version: number }>`PRAGMA user_version`);
    if (user_version >= CANVAS_TAB_FK_SCHEMA_VERSION) return;

    const needsRebuild = (
      await Promise.all(
        (["canvas_cards", "canvas_history", "canvas_requests"] as const).map(async (table) => {
          const fks = await run(
            sql<{ table: string }>`PRAGMA foreign_key_list(${sql.literal(table)})`,
          );
          return fks.some((fk) => fk.table === "canvas_boards");
        }),
      )
    ).some(Boolean);

    if (!needsRebuild) {
      await run(
        sql.withTransaction(
          Effect.gen(function* () {
            const [{ user_version: current }] = yield* sql<{
              user_version: number;
            }>`PRAGMA user_version`;
            if (current >= CANVAS_TAB_FK_SCHEMA_VERSION) return;
            yield* sql`DELETE FROM canvas_boards WHERE tab_id IN (SELECT id FROM live_tabs WHERE document IS NOT NULL AND json_extract(document, '$.type') = ${APP_TAB_TYPE})`;
            yield* sql`PRAGMA user_version = ${sql.literal(String(CANVAS_TAB_FK_SCHEMA_VERSION))}`;
          }),
        ),
      );
      return;
    }

    // SQLite requires disabling foreign key enforcement outside the transaction before
    // dropping/renaming tables referenced by child foreign keys (`canvas_chat`).
    await run(sql`PRAGMA foreign_keys = OFF`);
    try {
      await run(
        sql.withTransaction(
          Effect.gen(function* () {
            const [{ user_version: current }] = yield* sql<{
              user_version: number;
            }>`PRAGMA user_version`;
            if (current >= CANVAS_TAB_FK_SCHEMA_VERSION) return;

            yield* sql`DROP TABLE IF EXISTS canvas_cards_next`;
            yield* sql`CREATE TABLE canvas_cards_next (tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, card_id TEXT NOT NULL, type TEXT NOT NULL, type_version INTEGER NOT NULL, version INTEGER NOT NULL CHECK(version >= 0), content TEXT NOT NULL CHECK(json_valid(content)), deleted_at INTEGER, PRIMARY KEY(tab_id, card_id)) STRICT`;
            yield* sql`INSERT INTO canvas_cards_next(tab_id, card_id, type, type_version, version, content, deleted_at) SELECT tab_id, card_id, type, type_version, version, content, deleted_at FROM canvas_cards`;
            yield* sql`DROP TABLE canvas_cards`;
            yield* sql`ALTER TABLE canvas_cards_next RENAME TO canvas_cards`;

            yield* sql`DROP TABLE IF EXISTS canvas_history_next`;
            yield* sql`CREATE TABLE canvas_history_next (tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, scope TEXT NOT NULL, seq INTEGER NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, actor TEXT NOT NULL CHECK(actor IN ('person', 'agent')), kind TEXT NOT NULL CHECK(kind IN ('do', 'undo', 'redo')), undoes INTEGER, turn_id TEXT, label TEXT NOT NULL, ops TEXT NOT NULL CHECK(json_valid(ops)), inverse TEXT NOT NULL CHECK(json_valid(inverse)), result TEXT NOT NULL CHECK(json_valid(result)), bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(tab_id, scope, seq), UNIQUE(tab_id, request_id)) STRICT`;
            yield* sql`INSERT INTO canvas_history_next(tab_id, scope, seq, request_id, request_hash, actor, kind, undoes, turn_id, label, ops, inverse, result, bytes, created_at) SELECT tab_id, scope, seq, request_id, request_hash, actor, kind, undoes, turn_id, label, ops, inverse, result, bytes, created_at FROM canvas_history`;
            yield* sql`DROP TABLE canvas_history`;
            yield* sql`ALTER TABLE canvas_history_next RENAME TO canvas_history`;

            yield* sql`DROP TABLE IF EXISTS canvas_requests_next`;
            yield* sql`CREATE TABLE canvas_requests_next (tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL CHECK(json_valid(result)), created_at INTEGER NOT NULL, PRIMARY KEY(tab_id, request_id)) STRICT`;
            yield* sql`INSERT INTO canvas_requests_next(tab_id, request_id, request_hash, result, created_at) SELECT tab_id, request_id, request_hash, result, created_at FROM canvas_requests`;
            yield* sql`DROP TABLE canvas_requests`;
            yield* sql`ALTER TABLE canvas_requests_next RENAME TO canvas_requests`;

            yield* sql`DELETE FROM canvas_boards WHERE tab_id IN (SELECT id FROM live_tabs WHERE document IS NOT NULL AND json_extract(document, '$.type') = ${APP_TAB_TYPE})`;

            const violations = yield* sql<{ table: string; rowid: number; parent: string }>`
              PRAGMA foreign_key_check`;
            if (violations.length > 0) {
              return yield* Effect.fail(
                new Error(
                  `Foreign key check failed after canvas table rebuild (${violations.length} violation(s)).`,
                ),
              );
            }

            yield* sql`PRAGMA user_version = ${sql.literal(String(CANVAS_TAB_FK_SCHEMA_VERSION))}`;
          }),
        ),
      );
    } finally {
      await run(sql`PRAGMA foreign_keys = ON`);
    }

    const postViolations = await run(
      sql<{ table: string; rowid: number; parent: string }>`PRAGMA foreign_key_check`,
    );
    if (postViolations.length > 0) {
      throw new Error(
        `Foreign key check failed after schema 25 migration (${postViolations.length} violation(s)).`,
      );
    }
  }

  async snapshot(tabId: string): Promise<CanvasSnapshot | null> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const tab = yield* resolveCanvasTab(sql, tabId);
        if (!tab) return null;
        const board =
          tab.type === APP_TAB_TYPE
            ? { version: 0, cards: {} as CanvasSnapshot["board"]["cards"] }
            : yield* Effect.map(readTarget(sql, tabId, { board: true }), (target) => ({
                version: target!.version,
                cards: target!.content as CanvasSnapshot["board"]["cards"],
              }));
        const cards = yield* sql<{
          card_id: string;
          type: string;
          type_version: number;
          version: number;
          content: string;
        }>`SELECT card_id, type, type_version, version, content FROM canvas_cards WHERE tab_id = ${tabId} AND deleted_at IS NULL`;
        const steps = yield* sql<
          HistoryRow & { scope: string }
        >`SELECT scope, seq, kind, undoes, label FROM canvas_history WHERE tab_id = ${tabId} AND actor = 'person' ORDER BY seq`;
        const history: Record<string, CanvasHistoryState> = {};
        for (const scope of new Set(steps.map((row) => row.scope))) {
          const { undo, redo } = historyStacks(steps.filter((row) => row.scope === scope));
          history[scope] = {
            canUndo: undo.length > 0,
            canRedo: redo.length > 0,
            ...(undo.length ? { undoLabel: undo.at(-1)!.label } : {}),
            ...(redo.length ? { redoLabel: redo.at(-1)!.label } : {}),
          };
        }
        return {
          board,
          cards: Object.fromEntries(
            cards.map((row) => [
              row.card_id,
              {
                type: row.type,
                typeVersion: row.type_version,
                version: row.version,
                content: JSON.parse(row.content),
              },
            ]),
          ),
          history,
        };
      }),
    );
  }

  /** Reads one card's title: the tab title for an app tab, or its board card title on a canvas. */
  async cardTitle(tabId: string, cardId: string): Promise<string> {
    const { sql, run } = this.database;
    return run(
      Effect.gen(function* () {
        const [tabRow] = yield* sql<{
          document: string | null;
        }>`SELECT document FROM live_tabs WHERE id = ${tabId}`;
        const tab = tabRow?.document ? (JSON.parse(tabRow.document) as TabMeta) : null;
        if (!tab) return "";
        if (tab.type === APP_TAB_TYPE) return tab.title ?? "";
        const [boardRow] = yield* sql<{
          document: string;
        }>`SELECT document FROM canvas_boards WHERE tab_id = ${tabId}`;
        if (!boardRow) return "";
        const board = JSON.parse(boardRow.document) as Record<string, BoardCard>;
        return board[cardId]?.title ?? "";
      }),
    );
  }

  /** One card's type, version and content, or null when it is gone. */
  async card(
    tabId: string,
    cardId: string,
  ): Promise<{ type: string; version: number; content: CardContent } | null> {
    const row = await this.database.run(readTarget(this.database.sql, tabId, { card: cardId }));
    return row?.type ? { type: row.type, version: row.version, content: row.content } : null;
  }

  /** Ensures a live (opened, non-trashed) canvas tab has its `canvas_boards` row. */
  async ensureBoard(tabId: string): Promise<boolean> {
    const { sql, run } = this.database;
    return run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{
            document: string | null;
          }>`SELECT document FROM live_tabs WHERE id = ${tabId} AND opened = 1 AND trashed_at IS NULL`;
          const tab = row?.document ? (JSON.parse(row.document) as TabMeta) : null;
          if (tab?.type !== CANVAS_TAB_TYPE) return false;
          yield* sql`INSERT INTO canvas_boards(tab_id, version, document) VALUES (${tabId}, 0, '{}') ON CONFLICT(tab_id) DO NOTHING`;
          return true;
        }),
      ),
    );
  }

  /** Checks that a card or app belongs to an active (opened, non-trashed) tab and is not deleted. */
  async hasLiveCard(tabId: string, cardId: string): Promise<boolean> {
    const { sql, run } = this.database;
    const [row] = await run(
      sql<{ card_id: string }>`SELECT c.card_id
        FROM canvas_cards c
        JOIN live_tabs t ON t.id = c.tab_id
        WHERE c.tab_id = ${tabId}
          AND c.card_id = ${cardId}
          AND c.deleted_at IS NULL
          AND t.opened = 1
          AND t.trashed_at IS NULL`,
    );
    return Boolean(row);
  }

  /** Reads one live card inside an existing SQLite transaction. */
  readCardInTx(
    sql: Sql,
    tabId: string,
    cardId: string,
  ): Effect.Effect<
    { type: string; version: number; content: CardContent; serializedContent: string } | null,
    unknown
  > {
    return Effect.map(
      sql<{
        type: string;
        version: number;
        content: string;
      }>`SELECT type, version, content FROM canvas_cards WHERE tab_id = ${tabId} AND card_id = ${cardId} AND deleted_at IS NULL`,
      ([row]) =>
        row
          ? {
              type: row.type,
              version: row.version,
              content: JSON.parse(row.content) as CardContent,
              serializedContent: row.content,
            }
          : null,
    );
  }

  /**
   * Replaces a live card's content inside an existing SQLite transaction, enforcing `canvas_ids`
   * ownership, recording `canvas_requests` and `canvas_history`, and trimming history.
   */
  replaceCardContentInTx(
    sql: Sql,
    {
      tabId,
      cardId,
      targetContent,
      requestId,
      label,
      actor = "person",
      now = Date.now(),
    }: {
      tabId: string;
      cardId: string;
      targetContent: CardContent;
      requestId: string;
      label: string;
      actor?: CanvasActor;
      now?: number;
    },
  ): Effect.Effect<
    { readonly version: number; readonly changed: boolean; readonly serializedContent: string },
    unknown
  > {
    const readCard = this.readCardInTx.bind(this);
    return Effect.gen(function* () {
      const current = yield* readCard(sql, tabId, cardId);
      if (!current) {
        return yield* Effect.fail(new Error("This app card is no longer available."));
      }
      const ops = computeContentDiffOps(current.content, targetContent);
      if (ops.length === 0) {
        return {
          version: current.version,
          changed: false,
          serializedContent: current.serializedContent,
        };
      }
      yield* ensureCanvasIdsOwnedByCard(sql, tabId, cardId, targetContent);
      const applied = yield* attempt(() => {
        const result = applyOps(current.content, ops);
        validateCard(result.content, current.type);
        return result;
      });
      const nextVersion = current.version + 1;
      const serializedTarget = JSON.stringify(applied.content);
      yield* sql`UPDATE canvas_cards
        SET version = ${nextVersion}, content = ${serializedTarget}
        WHERE tab_id = ${tabId} AND card_id = ${cardId}`;
      const hash = stableHash({ target: { card: cardId }, requestId, ops });
      const writtenResult: CanvasWritten = {
        ok: true,
        version: nextVersion,
        refs: {},
        replayedOver: [],
        kept: [],
        label,
      };
      const commit: Commit = {
        tabId,
        target: { card: cardId },
        requestId,
        hash,
        actor,
        kind: "do",
        undoes: null,
        turnId: null,
        label,
        ops,
      };
      yield* record(sql, commit, applied.inverse, writtenResult, now);
      yield* trimHistory(sql, tabId, cardId, now);
      return {
        version: nextVersion,
        changed: true,
        serializedContent: serializedTarget,
      };
    });
  }

  reserveIds(tabId: string, count: number): Promise<string[]> {
    const { sql, mutate } = this.database;
    return mutate(
      sql.withTransaction(
        Effect.gen(function* () {
          if (!(yield* resolveCanvasTab(sql, tabId)))
            return yield* Effect.fail(new ChangeError("This canvas is gone."));
          return yield* newIds(sql, tabId, count);
        }),
      ),
      () => [],
    );
  }

  /**
   * Commits one change. An agent's change passes the `request` it was made from, so a retry
   * with the same request ID is matched against what the agent sent, not the ops worked out
   * from the content at the time. Its `warnings` are saved with the result, so a retry gets
   * them too.
   */
  change(
    change: CanvasChange,
    actor: CanvasActor,
    agent: { turnId: string; request: unknown; warnings: string[] } | null = null,
  ) {
    const turnId = agent?.turnId ?? null;
    const request = agent?.request;
    const hash =
      request === undefined
        ? stableHash({
            target: change.target,
            base: change.base,
            label: change.label,
            ops: change.ops,
          })
        : stableHash({ target: change.target, request });
    return this.write(change.tabId, change.target, change.requestId, hash, (sql, current) =>
      Effect.gen(function* () {
        const checked = yield* staleCheck(sql, change.tabId, change.target, change.base, current, [
          ...change.ops,
        ]);
        if ("stale" in checked) return refused("stale", checked.stale!);
        if ("conflict" in checked) return refused("conflict", checked.conflict!);
        const fresh = change.ops.filter((op) => op.id.startsWith("$")).length;
        const ids = yield* newIds(sql, change.tabId, fresh);
        const { ops, refs } = yield* attempt(() => resolveRefs(change.ops, () => ids.shift()!));
        return {
          commit: {
            tabId: change.tabId,
            target: change.target,
            requestId: change.requestId,
            hash,
            actor,
            kind: "do",
            undoes: null,
            turnId,
            label: change.label,
            ops,
          } satisfies Commit,
          refs,
          replayedOver: checked.replayedOver,
          kept: [],
          ...(agent?.warnings.length ? { warnings: agent.warnings } : {}),
        };
      }),
    );
  }

  /** The saved result of an agent request already answered, if there is one. */
  answered(
    tabId: string,
    target: CanvasTarget,
    requestId: string,
    request: unknown,
  ): Promise<CanvasWriteResult | undefined> {
    const { sql, run } = this.database;
    return run(receipt(sql, tabId, requestId, stableHash({ target, request })));
  }

  /**
   * Undoes every change one agent turn made to a card, as one step of the person's, keeping
   * fields anyone changed after the turn.
   */
  undoTurn(tabId: string, cardId: string, turnId: string, requestId: string) {
    const target = { card: cardId };
    const hash = stableHash({ target, undoTurn: turnId });
    return this.write(tabId, target, requestId, hash, (sql, current) =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          ops: string;
          inverse: string;
        }>`SELECT ops, inverse FROM canvas_history WHERE tab_id = ${tabId} AND scope = ${cardId} AND actor = 'agent' AND kind = 'do' AND turn_id = ${turnId} ORDER BY seq`;
        if (!rows.length) return refused("empty", "That turn has nothing left to undo.");
        // Each change is undone on its own, newest first, so a person's edit between two of the
        // turn's changes is what the earlier one finds and keeps.
        let content = current.content;
        const ops: CanvasOp[] = [];
        const kept = new Map<string, KeptField>();
        for (const row of rows.toReversed()) {
          const step = guardedInverse(
            content,
            JSON.parse(row.ops) as CanvasOp[],
            JSON.parse(row.inverse) as CanvasOp[],
          );
          content = applyOps(content, step.ops).content;
          ops.push(...step.ops);
          for (const field of step.kept) kept.set(`${field.id}/${field.field ?? ""}`, field);
        }
        const guarded = { ops, kept: [...kept.values()] };
        if (!guarded.ops.length)
          return refused("empty", "Everything that turn changed was changed again since.");
        return {
          commit: {
            tabId,
            target,
            requestId,
            hash,
            actor: "person",
            kind: "do",
            undoes: null,
            turnId: null,
            label: "Undo turn",
            ops: guarded.ops,
          } satisfies Commit,
          refs: {},
          replayedOver: [],
          kept: guarded.kept,
        };
      }),
    );
  }

  /**
   * Undoes every change one board-agent turn made across cards and the board in one transaction,
   * undoing card scopes before the board scope so newly created cards undo cleanly before removal.
   */
  undoBoardTurn(
    tabId: string,
    turnId: string,
    requestIdPrefix: string,
  ): Promise<BoardTurnUndoResult> {
    const { sql, mutate, onCardCommittedInTx } = this.database;
    const transaction = sql.withTransaction(
      Effect.gen(function* () {
        const tab = yield* resolveCanvasTab(sql, tabId);
        if (!tab || tab.type !== CANVAS_TAB_TYPE) {
          return {
            ok: false,
            code: "missing",
            message: "This canvas is gone.",
          } satisfies BoardTurnUndoResult;
        }
        const scopeRows = yield* sql<{
          scope: string;
        }>`SELECT DISTINCT scope FROM canvas_history WHERE tab_id = ${tabId} AND actor = 'agent' AND kind = 'do' AND turn_id = ${turnId}`;
        if (!scopeRows.length) {
          return {
            ok: false,
            code: "empty",
            message: "That turn has nothing left to undo.",
          } satisfies BoardTurnUndoResult;
        }
        // Undo card scopes before the board scope so a card created and edited in one turn
        // is still live when its card-level edits are rolled back.
        const scopes = scopeRows
          .map((row) => row.scope)
          .toSorted((a, b) => {
            if (a === "") return 1;
            if (b === "") return -1;
            return a.localeCompare(b);
          });
        const entries: { target: CanvasTarget; result: CanvasWritten }[] = [];
        let sawKept = false;
        const now = Date.now();
        for (const scope of scopes) {
          const target: CanvasTarget = scope === "" ? { board: true } : { card: scope };
          const requestId = `${requestIdPrefix}-${scope || "board"}`;
          const hash = stableHash({ target, undoTurn: turnId });
          const saved = yield* receipt(sql, tabId, requestId, hash);
          if (saved) {
            if (saved.ok) entries.push({ target, result: saved });
            continue;
          }
          const current = yield* readTarget(sql, tabId, target);
          if (!current) {
            if (scope === "") {
              return {
                ok: false,
                code: "missing",
                message: "This canvas is gone.",
              } satisfies BoardTurnUndoResult;
            }
            // A card edited in this turn may have been deleted by the person since.
            sawKept = true;
            continue;
          }
          const rows = yield* sql<{
            ops: string;
            inverse: string;
          }>`SELECT ops, inverse FROM canvas_history WHERE tab_id = ${tabId} AND scope = ${scope} AND actor = 'agent' AND kind = 'do' AND turn_id = ${turnId} ORDER BY seq`;
          let content = current.content;
          const ops: CanvasOp[] = [];
          const kept = new Map<string, KeptField>();
          for (const row of rows.toReversed()) {
            const step = guardedInverse(
              content,
              JSON.parse(row.ops) as CanvasOp[],
              JSON.parse(row.inverse) as CanvasOp[],
            );
            content = applyOps(content, step.ops).content;
            ops.push(...step.ops);
            for (const field of step.kept) kept.set(`${field.id}/${field.field ?? ""}`, field);
          }
          const keptList = [...kept.values()];
          if (keptList.length > 0) sawKept = true;
          if (!ops.length) continue;
          const commit: Commit = {
            tabId,
            target,
            requestId,
            hash,
            actor: "person",
            kind: "do",
            undoes: null,
            turnId: null,
            label: "Undo turn",
            ops,
          };
          yield* claimNewIds(sql, tabId, scope, current.content, ops);
          const applied = yield* attempt(() => {
            const result = applyOps(current.content, ops);
            validate(target, current.content, result.content, current.type);
            return result;
          });
          const { version, serializedContent } = yield* saveTarget(
            sql,
            commit,
            current,
            applied.content,
            now,
          );
          const written: CanvasWritten = {
            ok: true,
            version,
            refs: {},
            replayedOver: [],
            kept: keptList,
            label: commit.label,
          };
          yield* record(sql, commit, applied.inverse, written, now);
          yield* trimHistory(sql, tabId, scope, now);
          if (!("board" in target) && onCardCommittedInTx && current.type) {
            yield* onCardCommittedInTx(sql, {
              tabId,
              tabType: tab.type ?? "",
              cardId: target.card,
              cardType: current.type,
              version,
              content: applied.content,
              serializedContent,
              now,
            });
          }
          entries.push({ target, result: written });
        }
        if (!entries.length) {
          return {
            ok: false,
            code: "empty",
            message: sawKept
              ? "Everything that turn changed was changed again since."
              : "That turn has nothing left to undo.",
          } satisfies BoardTurnUndoResult;
        }
        return { ok: true, entries } satisfies BoardTurnUndoResult;
      }),
    );
    return mutate(
      Effect.catchIf(
        transaction,
        (error): error is ChangeError => error instanceof ChangeError,
        (error) =>
          Effect.succeed({
            ok: false,
            code: "invalid",
            message: error.message,
          } satisfies BoardTurnUndoResult),
      ),
      () => [],
    );
  }

  /** Undoes or redoes the actor's latest step in one scope, keeping fields changed since. */
  step(step: CanvasStep, actor: CanvasActor) {
    const hash = stableHash({ target: step.target, direction: step.direction });
    return this.write(step.tabId, step.target, step.requestId, hash, (sql, current) =>
      Effect.gen(function* () {
        const rows =
          yield* sql<HistoryRow>`SELECT seq, kind, undoes, label FROM canvas_history WHERE tab_id = ${step.tabId} AND scope = ${targetScope(step.target)} AND actor = ${actor} ORDER BY seq`;
        const stacks = historyStacks(rows);
        const entry = (step.direction === "undo" ? stacks.undo : stacks.redo).at(-1);
        if (!entry) return refused("empty", `Nothing to ${step.direction}.`);
        const [saved] = yield* sql<{
          ops: string;
          inverse: string;
        }>`SELECT ops, inverse FROM canvas_history WHERE tab_id = ${step.tabId} AND scope = ${targetScope(step.target)} AND seq = ${entry.seq}`;
        const guarded = guardedInverse(
          current.content,
          JSON.parse(saved.ops),
          JSON.parse(saved.inverse),
        );
        return {
          commit: {
            tabId: step.tabId,
            target: step.target,
            requestId: step.requestId,
            hash,
            actor,
            kind: step.direction,
            undoes: entry.seq,
            turnId: null,
            label: entry.label,
            ops: guarded.ops,
          } satisfies Commit,
          refs: {},
          replayedOver: [],
          kept: guarded.kept,
        };
      }),
    );
  }

  private write(
    tabId: string,
    target: CanvasTarget,
    requestId: string,
    hash: string,
    plan: (sql: Sql, current: Target) => Effect.Effect<Planned, unknown>,
  ): Promise<CanvasWriteResult> {
    const { sql, mutate, onCardCommittedInTx } = this.database;
    const transaction = sql.withTransaction(
      Effect.gen(function* () {
        const saved = yield* receipt(sql, tabId, requestId, hash);
        if (saved) return saved;
        const tab = yield* resolveCanvasTab(sql, tabId);
        if (!tab) return refused("missing", "This canvas is gone.");
        if ("board" in target && tab.type === APP_TAB_TYPE)
          return refused("invalid", "An app tab has no board.");
        const current = yield* readTarget(sql, tabId, target);
        if (!current) return refused("missing", "This card is gone.");
        const planned = yield* plan(sql, current);
        if ("ok" in planned) return planned;
        const { commit } = planned;
        yield* claimNewIds(sql, tabId, targetScope(target), current.content, commit.ops);
        const applied = yield* attempt(() => {
          const result = applyOps(current.content, commit.ops);
          validate(target, current.content, result.content, current.type);
          return result;
        });
        const now = Date.now();
        const { version, serializedContent } = yield* saveTarget(
          sql,
          commit,
          current,
          applied.content,
          now,
        );
        const result: CanvasWritten = {
          ok: true,
          version,
          refs: planned.refs,
          replayedOver: planned.replayedOver,
          kept: planned.kept,
          label: commit.label,
          ...(planned.warnings ? { warnings: planned.warnings } : {}),
        };
        yield* record(sql, commit, applied.inverse, result, now);
        yield* trimHistory(sql, tabId, targetScope(target), now);
        if (!("board" in target) && onCardCommittedInTx && current.type) {
          yield* onCardCommittedInTx(sql, {
            tabId,
            tabType: tab.type ?? "",
            cardId: target.card,
            cardType: current.type,
            version,
            content: applied.content,
            serializedContent,
            now,
          });
        }
        return result;
      }),
    );
    return mutate(
      Effect.catchIf(
        transaction,
        (error): error is ChangeError => error instanceof ChangeError,
        (error) => Effect.succeed(refused("invalid", error.message)),
      ),
      () => [],
    );
  }
}
