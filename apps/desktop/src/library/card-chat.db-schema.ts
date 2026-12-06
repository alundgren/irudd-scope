import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../../packages/sqlite/src/schema.ts";

export const CHAT_SCHEMA_VERSION = 20;

export const cardChatV20Step = {
  id: "card-chat-v20",
  domain: "canvas",
  version: CHAT_SCHEMA_VERSION,
  sqlBefore: [
    "CREATE TABLE IF NOT EXISTS canvas_chat (tab_id TEXT NOT NULL, card_id TEXT NOT NULL, harness TEXT CHECK(harness IN ('claude', 'codex')), harness_session TEXT, running INTEGER NOT NULL CHECK(running IN (0, 1)), items TEXT NOT NULL CHECK(json_valid(items) AND json_type(items) = 'array'), turn TEXT CHECK(turn IS NULL OR json_valid(turn)), updated_at INTEGER NOT NULL, PRIMARY KEY(tab_id, card_id), FOREIGN KEY(tab_id, card_id) REFERENCES canvas_cards(tab_id, card_id) ON DELETE CASCADE) STRICT",
    "CREATE TABLE IF NOT EXISTS canvas_chat_folders (card_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL) STRICT",
    `PRAGMA user_version = ${CHAT_SCHEMA_VERSION}`,
  ],
} as const;

export const cardChatSteps = defineSchemaFragment([cardChatV20Step]);

export const cardChatJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "canvas_chat",
    column: "items",
    contract: "ChatItem[]",
    source: "apps/desktop/src/plugins/canvas/chat/contract.ts",
  },
  {
    table: "canvas_chat",
    column: "turn",
    contract: "SavedChatTurn",
    source: "apps/desktop/src/library/card-chat-store.ts",
  },
];
