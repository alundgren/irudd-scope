import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../../packages/sqlite/src/schema.ts";

export const voiceV7Step = {
  id: "desktop-voice-v7",
  domain: "voice",
  version: 7,
  sqlBefore: [
    `CREATE TABLE IF NOT EXISTS voice_requests (
  request_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  receipt TEXT NOT NULL CHECK (json_valid(receipt)),
  audio BLOB
) STRICT`,
  ],
} as const;

export const voiceSteps = defineSchemaFragment([voiceV7Step]);

export const voiceJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "voice_requests",
    column: "receipt",
    contract: "VoiceReceipt",
    source: "packages/protocol/src/voice.ts",
  },
];
