import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import { runSqlStatements } from "../sqlite-schema-runner.ts";
import { CHAT_SCHEMA_VERSION, cardChatV20Step } from "./card-chat.db-schema.ts";
import type { ChatHarnessId, ChatItem } from "../plugins/canvas/chat/contract.ts";

type Database = {
  sql: SqliteClient.SqliteClient;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

export { CHAT_SCHEMA_VERSION };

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
      yield* runSqlStatements(sql, cardChatV20Step.sqlBefore);
    }),
  );
}

export class CardChatStore {
  constructor(private readonly database: Database) {}

  initialize(): Promise<void> {
    return this.database.run(createChatTable(this.database.sql));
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

  /** Saves a card's chat. A card without a row, such as one deleted for good, keeps nothing. */
  async save(tabId: string, cardId: string, chat: SavedChat): Promise<void> {
    const { sql, run } = this.database;
    await run(
      sql`INSERT INTO canvas_chat(tab_id, card_id, harness, harness_session, running, items, turn, updated_at) SELECT ${tabId}, ${cardId}, ${chat.harness}, ${chat.session}, ${chat.running ? 1 : 0}, ${JSON.stringify(chat.items)}, ${chat.turn ? JSON.stringify(chat.turn) : null}, ${Date.now()} WHERE EXISTS (SELECT 1 FROM canvas_cards WHERE tab_id = ${tabId} AND card_id = ${cardId}) ON CONFLICT(tab_id, card_id) DO UPDATE SET harness = excluded.harness, harness_session = excluded.harness_session, running = excluded.running, items = excluded.items, turn = excluded.turn, updated_at = excluded.updated_at`,
    );
  }

  async folderMade(cardId: string): Promise<void> {
    const { sql, run } = this.database;
    await run(
      sql`INSERT INTO canvas_chat_folders(card_id, created_at) VALUES (${cardId}, ${Date.now()}) ON CONFLICT(card_id) DO NOTHING`,
    );
  }

  /** Cards whose folder this Scope made and that are gone for good: no row can bring them back. */
  async goneFolders(): Promise<string[]> {
    const { sql, run } = this.database;
    const rows = await run(
      sql<{
        card_id: string;
      }>`SELECT card_id FROM canvas_chat_folders WHERE card_id NOT IN (SELECT card_id FROM canvas_cards)`,
    );
    return rows.map((row) => row.card_id);
  }

  async forgetFolder(cardId: string): Promise<void> {
    const { sql, run } = this.database;
    await run(sql`DELETE FROM canvas_chat_folders WHERE card_id = ${cardId}`);
  }
}
