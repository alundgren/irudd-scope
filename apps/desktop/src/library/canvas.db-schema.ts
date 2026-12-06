import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../../packages/sqlite/src/schema.ts";

export const CANVAS_SCHEMA_VERSION = 19;

export const canvasV19Step = {
  id: "canvas-v19",
  domain: "canvas",
  version: CANVAS_SCHEMA_VERSION,
  sqlBefore: [
    "CREATE TABLE IF NOT EXISTS canvas_boards (tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE, version INTEGER NOT NULL CHECK(version >= 0), document TEXT NOT NULL CHECK(json_valid(document))) STRICT",
    "CREATE TABLE IF NOT EXISTS canvas_cards (tab_id TEXT NOT NULL REFERENCES canvas_boards(tab_id) ON DELETE CASCADE, card_id TEXT NOT NULL, type TEXT NOT NULL, type_version INTEGER NOT NULL, version INTEGER NOT NULL CHECK(version >= 0), content TEXT NOT NULL CHECK(json_valid(content)), deleted_at INTEGER, PRIMARY KEY(tab_id, card_id)) STRICT",
    "CREATE TABLE IF NOT EXISTS canvas_history (tab_id TEXT NOT NULL REFERENCES canvas_boards(tab_id) ON DELETE CASCADE, scope TEXT NOT NULL, seq INTEGER NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, actor TEXT NOT NULL CHECK(actor IN ('person', 'agent')), kind TEXT NOT NULL CHECK(kind IN ('do', 'undo', 'redo')), undoes INTEGER, turn_id TEXT, label TEXT NOT NULL, ops TEXT NOT NULL CHECK(json_valid(ops)), inverse TEXT NOT NULL CHECK(json_valid(inverse)), result TEXT NOT NULL CHECK(json_valid(result)), bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(tab_id, scope, seq), UNIQUE(tab_id, request_id)) STRICT",
    "CREATE TABLE IF NOT EXISTS canvas_ids (id TEXT PRIMARY KEY, tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, scope TEXT) STRICT",
    "CREATE TABLE IF NOT EXISTS canvas_requests (tab_id TEXT NOT NULL REFERENCES canvas_boards(tab_id) ON DELETE CASCADE, request_id TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL CHECK(json_valid(result)), created_at INTEGER NOT NULL, PRIMARY KEY(tab_id, request_id)) STRICT",
    "CREATE INDEX IF NOT EXISTS canvas_ids_tab ON canvas_ids(tab_id)",
  ],
  sqlAfter: [`PRAGMA user_version = ${CANVAS_SCHEMA_VERSION}`],
} as const;

export const canvasSteps = defineSchemaFragment([canvasV19Step]);

export const canvasJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "canvas_boards",
    column: "document",
    contract: "Record<string, BoardCard>",
    source: "apps/desktop/src/plugins/canvas/contract.ts",
  },
  {
    table: "canvas_cards",
    column: "content",
    contract: "CardContent",
    source: "apps/desktop/src/plugins/canvas/contract.ts",
  },
  {
    table: "canvas_history",
    column: "ops",
    contract: "CanvasOp[]",
    source: "apps/desktop/src/plugins/canvas/contract.ts",
  },
  {
    table: "canvas_history",
    column: "inverse",
    contract: "CanvasOp[]",
    source: "apps/desktop/src/plugins/canvas/contract.ts",
  },
  {
    table: "canvas_history",
    column: "result",
    contract: "CanvasWritten",
    source: "apps/desktop/src/plugins/canvas/contract.ts",
  },
  {
    table: "canvas_requests",
    column: "result",
    contract: "CanvasWritten",
    source: "apps/desktop/src/plugins/canvas/contract.ts",
  },
];
