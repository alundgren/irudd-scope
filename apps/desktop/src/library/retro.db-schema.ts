import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../../packages/sqlite/src/schema.ts";

export const retroV11Step = {
  id: "retro-v11",
  domain: "retro",
  additiveNoVersionBump: true,
  sqlBefore: [
    "CREATE TABLE IF NOT EXISTS retro_reports(tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE, document TEXT NOT NULL CHECK(json_valid(document))) STRICT",
    "CREATE TABLE IF NOT EXISTS retro_sessions(tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, identity TEXT NOT NULL, document TEXT NOT NULL CHECK(json_valid(document)), PRIMARY KEY(tab_id,identity)) STRICT",
    "CREATE TABLE IF NOT EXISTS retro_receipts(tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, request_id TEXT NOT NULL, payload TEXT NOT NULL, reply TEXT NOT NULL CHECK(json_valid(reply)), PRIMARY KEY(tab_id,request_id)) STRICT",
    "CREATE TABLE IF NOT EXISTS retro_audits(source_id TEXT NOT NULL, runtime TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('reviewed','agent')), at TEXT NOT NULL, PRIMARY KEY(source_id,runtime,session_id,role)) STRICT",
    "CREATE TABLE IF NOT EXISTS retro_initialization(source_id TEXT NOT NULL, runtime TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('all','from-now')), cutoff TEXT NOT NULL, PRIMARY KEY(source_id,runtime)) STRICT",
  ],
} as const;

export const retroV12Step = {
  id: "retro-v12",
  domain: "retro",
  version: 12,
  sqlBefore: [
    "ALTER TABLE retro_initialization RENAME TO retro_initialization_old",
    "CREATE TABLE retro_initialization(source_id TEXT NOT NULL, runtime TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('all','from-now','from-date')), cutoff TEXT NOT NULL, PRIMARY KEY(source_id,runtime)) STRICT",
  ],
  dataHook: "copyRetroInitialization",
  sqlAfter: ["DROP TABLE retro_initialization_old", "PRAGMA user_version = 12"],
} as const;

export const retroSteps = defineSchemaFragment([retroV11Step, retroV12Step]);

export const retroJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "retro_reports",
    column: "document",
    contract: "RetroReportDocument",
    source: "apps/desktop/src/library/retro-store.ts",
  },
  {
    table: "retro_sessions",
    column: "document",
    contract: "RetroSession",
    source: "packages/protocol/src/retro.ts",
  },
  {
    table: "retro_receipts",
    column: "reply",
    contract: "RetroReply",
    source: "packages/protocol/src/retro.ts",
  },
];
