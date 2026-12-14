import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import { APP_CARD_ID } from "../canvas-records/contract.ts";
import type {
  ChatHarnessId,
  ChatImageData,
  ChatImageMediaType,
  ChatImageUpload,
  ChatItem,
} from "../card-chat/contract.ts";
import { validateChatImages } from "../card-chat/images.ts";

type Database = {
  sql: SqliteClient.SqliteClient;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

export const CHAT_SCHEMA_VERSION = 20;
export const CHAT_IMAGES_SCHEMA_VERSION = 28;

export type SavedChatImage = {
  id: string;
  mediaType: ChatImageMediaType;
  bytes: Uint8Array;
  width: number;
  height: number;
  name?: string;
};

/** What Scope keeps of one card's chat: what the panel shows and how to continue it. */
export type SavedChat = {
  harness: ChatHarnessId | null;
  session: string | null;
  /** A turn was running when this was saved; after a restart it shows as interrupted. */
  running: boolean;
  items: ChatItem[];
  /** The running turn's ID and changes, so Undo turn still works after a restart. */
  turn: { id: string; changes: string[] } | null;
};

/**
 * One row per card chat. It goes away with the card's row, which stays while the board's
 * history can still bring a deleted card back.
 */
export function createChatTable(sql: SqliteClient.SqliteClient) {
  return sql.withTransaction(
    Effect.gen(function* () {
      const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      if (user_version >= CHAT_SCHEMA_VERSION) return;
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_chat (tab_id TEXT NOT NULL, card_id TEXT NOT NULL, harness TEXT CHECK(harness IN ('claude', 'codex')), harness_session TEXT, running INTEGER NOT NULL CHECK(running IN (0, 1)), items TEXT NOT NULL CHECK(json_valid(items) AND json_type(items) = 'array'), turn TEXT CHECK(turn IS NULL OR json_valid(turn)), updated_at INTEGER NOT NULL, PRIMARY KEY(tab_id, card_id), FOREIGN KEY(tab_id, card_id) REFERENCES canvas_cards(tab_id, card_id) ON DELETE CASCADE) STRICT`;
      // The working folders this Scope made, so cleanup never touches another Scope's folders.
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_chat_folders (card_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL) STRICT`;
      yield* sql`PRAGMA user_version = ${sql.literal(String(CHAT_SCHEMA_VERSION))}`;
    }),
  );
}

export function createChatImagesTable(sql: SqliteClient.SqliteClient) {
  return sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS canvas_chat_images (
        id TEXT PRIMARY KEY,
        tab_id TEXT NOT NULL,
        card_id TEXT NOT NULL,
        media_type TEXT NOT NULL CHECK(media_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
        bytes BLOB NOT NULL,
        width INTEGER,
        height INTEGER,
        name TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(tab_id, card_id) REFERENCES canvas_cards(tab_id, card_id) ON DELETE CASCADE
      ) STRICT`;
      yield* sql`CREATE INDEX IF NOT EXISTS canvas_chat_images_card_idx ON canvas_chat_images(tab_id, card_id)`;
      const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      if (user_version < CHAT_IMAGES_SCHEMA_VERSION) {
        yield* sql`PRAGMA user_version = ${sql.literal(String(CHAT_IMAGES_SCHEMA_VERSION))}`;
      }
    }),
  );
}

function referencedImageIds(items: readonly ChatItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.kind === "message" && item.images?.length) {
      for (const image of item.images) ids.add(image.id);
    }
  }
  return ids;
}

export class CardChatStore {
  constructor(private readonly database: Database) {}

  initialize(): Promise<void> {
    return this.database.run(createChatTable(this.database.sql));
  }

  initializeImages(): Promise<void> {
    return this.database.run(createChatImagesTable(this.database.sql));
  }

  async read(tabId: string, cardId: string): Promise<SavedChat | null> {
    const { sql, run } = this.database;
    const [row] = await run(
      sql<{
        harness: ChatHarnessId | null;
        harness_session: string | null;
        running: number;
        items: string;
        turn: string | null;
      }>`SELECT harness, harness_session, running, items, turn FROM canvas_chat WHERE tab_id = ${tabId} AND card_id = ${cardId}`,
    );
    if (!row) return null;
    return {
      harness: row.harness,
      session: row.harness_session,
      running: row.running === 1,
      items: JSON.parse(row.items) as ChatItem[],
      turn: row.turn ? (JSON.parse(row.turn) as SavedChat["turn"]) : null,
    };
  }

  /** Saves a card's chat and prunes any image rows no longer referenced by `chat.items`. */
  async save(tabId: string, cardId: string, chat: SavedChat): Promise<void> {
    const { sql, run } = this.database;
    const referenced = referencedImageIds(chat.items);
    await run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO canvas_chat(tab_id, card_id, harness, harness_session, running, items, turn, updated_at) SELECT ${tabId}, ${cardId}, ${chat.harness}, ${chat.session}, ${chat.running ? 1 : 0}, ${JSON.stringify(chat.items)}, ${chat.turn ? JSON.stringify(chat.turn) : null}, ${Date.now()} WHERE EXISTS (SELECT 1 FROM canvas_cards WHERE tab_id = ${tabId} AND card_id = ${cardId}) ON CONFLICT(tab_id, card_id) DO UPDATE SET harness = excluded.harness, harness_session = excluded.harness_session, running = excluded.running, items = excluded.items, turn = excluded.turn, updated_at = excluded.updated_at`;
          const existing = yield* sql<{
            id: string;
          }>`SELECT id FROM canvas_chat_images WHERE tab_id = ${tabId} AND card_id = ${cardId}`;
          const stale = existing.map((row) => row.id).filter((id) => !referenced.has(id));
          if (stale.length > 0) {
            yield* sql`DELETE FROM canvas_chat_images WHERE tab_id = ${tabId} AND card_id = ${cardId} AND ${sql.in("id", stale)}`;
          }
        }),
      ),
    );
  }

  /** Validates and stores image bytes for one card chat message in `canvas_chat_images`. */
  async saveImages(
    tabId: string,
    cardId: string,
    uploads: readonly ChatImageUpload[],
  ): Promise<SavedChatImage[]> {
    const validated = validateChatImages(uploads);
    if (validated.length === 0) return [];
    const { sql, run } = this.database;
    const now = Date.now();
    return run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [card] = yield* sql<{
            card_id: string;
          }>`SELECT card_id FROM canvas_cards WHERE tab_id = ${tabId} AND card_id = ${cardId}`;
          if (!card) return yield* Effect.fail(new Error("This card is gone."));
          const saved: SavedChatImage[] = [];
          for (const image of validated) {
            const id = randomUUID();
            yield* sql`INSERT INTO canvas_chat_images(id, tab_id, card_id, media_type, bytes, width, height, name, created_at)
              VALUES (${id}, ${tabId}, ${cardId}, ${image.mediaType}, ${image.bytes}, ${image.width}, ${image.height}, ${image.name ?? null}, ${now})`;
            saved.push({
              id,
              mediaType: image.mediaType,
              bytes: image.bytes,
              width: image.width,
              height: image.height,
              ...(image.name ? { name: image.name } : {}),
            });
          }
          return saved;
        }),
      ),
    );
  }

  /** Reads one stored chat image only when it belongs to `(tabId, cardId)`. */
  async readImage(tabId: string, cardId: string, id: string): Promise<ChatImageData | null> {
    const { sql, run } = this.database;
    const [row] = await run(
      sql<{
        media_type: ChatImageMediaType;
        bytes: Uint8Array;
      }>`SELECT media_type, bytes FROM canvas_chat_images WHERE id = ${id} AND tab_id = ${tabId} AND card_id = ${cardId}`,
    );
    if (!row) return null;
    return {
      mediaType: row.media_type,
      bytes: new Uint8Array(row.bytes),
    };
  }

  async folderMade(folderKey: string): Promise<void> {
    const { sql, run } = this.database;
    await run(
      sql`INSERT INTO canvas_chat_folders(card_id, created_at) VALUES (${folderKey}, ${Date.now()}) ON CONFLICT(card_id) DO NOTHING`,
    );
  }

  /** Cards or app tabs whose folder this Scope made and that are gone for good: no row can bring them back. */
  async goneFolders(): Promise<string[]> {
    const { sql, run } = this.database;
    const appPrefix = `${APP_CARD_ID}-`;
    const rows = await run(
      sql<{
        card_id: string;
      }>`SELECT card_id FROM canvas_chat_folders
        WHERE (
          card_id NOT LIKE ${`${appPrefix}%`}
          AND card_id NOT IN (SELECT card_id FROM canvas_cards)
        ) OR (
          card_id LIKE ${`${appPrefix}%`}
          AND substr(card_id, ${appPrefix.length + 1}) NOT IN (
            SELECT tab_id FROM canvas_cards WHERE card_id = ${APP_CARD_ID}
          )
        )`,
    );
    return rows.map((row) => row.card_id);
  }

  async forgetFolder(folderKey: string): Promise<void> {
    const { sql, run } = this.database;
    await run(sql`DELETE FROM canvas_chat_folders WHERE card_id = ${folderKey}`);
  }
}
