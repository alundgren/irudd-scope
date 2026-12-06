import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../../packages/sqlite/src/schema.ts";

export const coreV2Step = {
  id: "core-v2",
  domain: "core",
  version: 2,
  sqlBefore: [
    `CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision > 0),
  document TEXT NOT NULL CHECK (json_valid(document))
) STRICT`,
    `CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  content BLOB NOT NULL CHECK (length(content) <= 33554432)
) STRICT`,
  ],
  dataHook: "importLegacyBlobs",
  sqlAfter: ["PRAGMA user_version = 2"],
} as const;

export const coreV3Step = {
  id: "core-v3",
  domain: "core",
  version: 3,
  sqlBefore: [
    `CREATE TABLE live_tabs (
  id TEXT PRIMARY KEY, artifact_id TEXT, opened INTEGER NOT NULL CHECK (opened IN (0, 1)),
  document TEXT CHECK (document IS NULL OR json_valid(document)), position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) STRICT`,
    "CREATE INDEX live_tabs_artifact ON live_tabs(artifact_id)",
    "CREATE TABLE lifecycle (name TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT",
    `CREATE TABLE tab_blobs (
  tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
  blob_id TEXT NOT NULL REFERENCES blobs(id), staged_until INTEGER NOT NULL,
  PRIMARY KEY(tab_id, blob_id)
) STRICT`,
    "CREATE INDEX tab_blobs_blob ON tab_blobs(blob_id)",
    `CREATE TABLE tab_drafts (
  tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE,
  document TEXT NOT NULL CHECK (json_valid(document))
) STRICT`,
    `CREATE TABLE artifacts_next (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision > 0),
  document TEXT NOT NULL CHECK (json_valid(document)),
  tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, blob_id TEXT NOT NULL,
  FOREIGN KEY(tab_id, blob_id) REFERENCES tab_blobs(tab_id, blob_id) ON DELETE CASCADE
) STRICT`,
  ],
  dataHook: "migrateArtifactsToTabs",
  sqlAfter: [
    "DROP TABLE artifacts",
    "ALTER TABLE artifacts_next RENAME TO artifacts",
    "CREATE INDEX artifacts_content ON artifacts(tab_id, blob_id)",
    `CREATE TRIGGER remove_unused_blob AFTER DELETE ON tab_blobs BEGIN
  DELETE FROM blobs WHERE id = OLD.blob_id AND NOT EXISTS (SELECT 1 FROM tab_blobs WHERE blob_id = OLD.blob_id);
END`,
    "PRAGMA user_version = 3",
  ],
} as const;

export const coreV4Step = {
  id: "core-v4",
  domain: "core",
  version: 4,
  sqlBefore: [
    "CREATE UNIQUE INDEX IF NOT EXISTS artifacts_name ON artifacts(json_extract(document, '$.name')) WHERE json_extract(document, '$.name') IS NOT NULL",
    "PRAGMA user_version = 4",
  ],
} as const;

export const coreV5Step = {
  id: "core-v5",
  domain: "core",
  version: 5,
  sqlBefore: [
    "ALTER TABLE live_tabs ADD COLUMN permanent INTEGER NOT NULL DEFAULT 0 CHECK (permanent IN (0, 1))",
    "ALTER TABLE live_tabs ADD COLUMN last_visible_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE live_tabs ADD COLUMN trashed_at INTEGER",
  ],
  dataHook: "seedRetentionTimestamps",
  sqlAfter: ["PRAGMA user_version = 5"],
} as const;

export const publicationsV8Step = {
  id: "publications-v8",
  domain: "publications",
  version: 8,
  sqlBefore: [
    "CREATE TABLE publications(tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, provider TEXT NOT NULL CHECK(provider IN ('claude', 'sites')), checkpoint TEXT CHECK(checkpoint IS NULL OR json_valid(checkpoint)), operation TEXT CHECK(operation IS NULL OR json_valid(operation)), checkpoint_blob TEXT, operation_blob TEXT, PRIMARY KEY(tab_id, provider), FOREIGN KEY(tab_id, checkpoint_blob) REFERENCES tab_blobs(tab_id, blob_id) ON DELETE CASCADE, FOREIGN KEY(tab_id, operation_blob) REFERENCES tab_blobs(tab_id, blob_id) ON DELETE CASCADE) STRICT",
    "CREATE UNIQUE INDEX publication_operations ON publications(tab_id, json_extract(operation, '$.operationId')) WHERE operation IS NOT NULL",
    "PRAGMA user_version = 8",
  ],
} as const;

export const planFeedbackRemovalV15Step = {
  id: "plans-v15",
  domain: "core",
  version: 15,
  sqlBefore: [
    "DROP TABLE IF EXISTS plan_drafts",
    "DROP TABLE IF EXISTS plan_receipts",
    "DROP TABLE IF EXISTS plan_records",
    "DROP TABLE IF EXISTS plan_images",
    "DROP TABLE IF EXISTS plan_revisions",
    "DROP TABLE IF EXISTS plan_state",
    "PRAGMA user_version = 15",
  ],
} as const;

export const legacyPlansV16Step = {
  id: "plans-v16",
  domain: "core",
  version: 16,
  dataHook: "convertLegacyPlans",
  sqlAfter: ["PRAGMA user_version = 16"],
} as const;

export const guestSharingRemovalV17Step = {
  id: "guest-removal-v17",
  domain: "core",
  version: 17,
  sqlBefore: [
    "DROP TRIGGER IF EXISTS guest_tab_version",
    "DROP TRIGGER IF EXISTS guest_artifact_version",
    "DROP TABLE IF EXISTS guest_operations",
  ],
  dataHook: "removeGuestClock",
  sqlAfter: ["PRAGMA user_version = 17"],
} as const;

export const planUpgradeV18Step = {
  id: "plans-v18",
  domain: "core",
  version: 18,
  dataHook: "upgradePlanDocuments",
  sqlAfter: ["PRAGMA user_version = 18"],
} as const;

export const coreSteps = defineSchemaFragment([
  coreV2Step,
  coreV3Step,
  coreV4Step,
  coreV5Step,
  publicationsV8Step,
  planFeedbackRemovalV15Step,
  legacyPlansV16Step,
  guestSharingRemovalV17Step,
  planUpgradeV18Step,
]);

export const coreJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "artifacts",
    column: "document",
    contract: "Artifact",
    source: "packages/protocol/src/index.ts",
  },
  {
    table: "live_tabs",
    column: "document",
    contract: "Tab",
    source: "apps/desktop/src/workspace/contract.ts",
  },
  {
    table: "tab_drafts",
    column: "document",
    contract: "SketchpadDraft | PromptDraft",
    source: "apps/desktop/src/plugins/sketchpad/contract.ts",
    notes:
      "Also stores PromptDraft (apps/desktop/src/plugins/prompts/contract.ts) for prompts tabs.",
  },
  {
    table: "publications",
    column: "checkpoint",
    contract: "RetainedPublicationCheckpoint",
    source: "docs/storage.md",
    notes: "Inactive retained external publication checkpoint JSON.",
  },
  {
    table: "publications",
    column: "operation",
    contract: "RetainedPublicationOperation",
    source: "docs/storage.md",
    notes: "Inactive retained external publication operation JSON.",
  },
];
