import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../../packages/sqlite/src/schema.ts";

export const promptV14Step = {
  id: "prompts-v14",
  domain: "prompts",
  version: 14,
  sqlBefore: [
    "CREATE TABLE IF NOT EXISTS prompt_state (id INTEGER PRIMARY KEY CHECK(id = 1), workspace TEXT NOT NULL CHECK(json_valid(workspace)), library_revision INTEGER NOT NULL CHECK(library_revision >= 0)) STRICT",
    "CREATE TABLE IF NOT EXISTS prompt_images (id TEXT PRIMARY KEY, metadata TEXT NOT NULL CHECK(json_valid(metadata)), content BLOB NOT NULL CHECK(length(content) <= 8388608)) STRICT",
    "CREATE TABLE IF NOT EXISTS prompt_items (id TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(json_valid(document)), image_id TEXT REFERENCES prompt_images(id)) STRICT",
    "CREATE INDEX IF NOT EXISTS prompt_items_image ON prompt_items(image_id)",
    "CREATE TABLE IF NOT EXISTS prompt_receipts (request_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, receipt TEXT NOT NULL CHECK(json_valid(receipt))) STRICT",
    "CREATE INDEX IF NOT EXISTS prompt_created_items ON prompt_receipts(json_extract(receipt, '$.itemId')) WHERE json_extract(receipt, '$.action') = 'create-item'",
  ],
  dataHook: "seedPromptWorkspace",
  sqlAfter: ["PRAGMA user_version = 14"],
} as const;

export const promptSteps = defineSchemaFragment([promptV14Step]);

export const promptJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "prompt_state",
    column: "workspace",
    contract: "PromptWorkspace",
    source: "packages/protocol/src/prompts.ts",
  },
  {
    table: "prompt_images",
    column: "metadata",
    contract: "PromptImage",
    source: "packages/protocol/src/prompts.ts",
  },
  {
    table: "prompt_items",
    column: "document",
    contract: "PromptItem",
    source: "packages/protocol/src/prompts.ts",
  },
  {
    table: "prompt_receipts",
    column: "receipt",
    contract: "PromptReceipt",
    source: "packages/protocol/src/prompts.ts",
  },
];
