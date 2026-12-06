import {
  defineDatabaseSchema,
  type JsonContractBinding,
} from "../../../packages/sqlite/src/schema.ts";
import {
  maintenanceJsonContracts,
  maintenanceSteps,
} from "../../../packages/sqlite/src/maintenance.db-schema.ts";

export const HUB_SCHEMA_VERSION = 4;

export const hubSettingsStep = {
  id: "hub-settings",
  domain: "settings",
  version: HUB_SCHEMA_VERSION,
  sqlBefore: [
    "CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
  ],
} as const;

export const hubPublicationQueueStep = {
  id: "hub-publication-queue",
  domain: "publication-queue",
  version: HUB_SCHEMA_VERSION,
  sqlBefore: [
    `CREATE TABLE IF NOT EXISTS publication_queue (
  id TEXT PRIMARY KEY, tab_id TEXT NOT NULL UNIQUE, expected_revision INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, blob TEXT, content BLOB, document TEXT,
  writing INTEGER NOT NULL DEFAULT 0, error TEXT
) STRICT`,
  ],
} as const;

export const hubArtifactMetadataV4Step = {
  id: "hub-artifact-metadata-v4",
  domain: "artifact-metadata",
  version: HUB_SCHEMA_VERSION,
  sqlBefore: [
    `CREATE TABLE IF NOT EXISTS artifact_metadata (
  id TEXT PRIMARY KEY, name TEXT, revision INTEGER NOT NULL,
  document TEXT NOT NULL, observed_at INTEGER NOT NULL
) STRICT`,
    "CREATE INDEX IF NOT EXISTS artifact_metadata_name ON artifact_metadata(name)",
    `PRAGMA user_version = ${HUB_SCHEMA_VERSION}`,
  ],
} as const;

const hubJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "settings",
    column: "value",
    contract: "HubSettingValue",
    source: "apps/hub/src/state.ts",
    notes:
      "Keyed setting values: configuration (Configuration JSON), update (HubUpdateStatus JSON), memory (MemoryConfiguration JSON), folder-operations-v1 (FolderOperationsJournal JSON), plus credential hashes and pairing strings.",
  },
  {
    table: "publication_queue",
    column: "document",
    contract: "ArtifactWrite",
    source: "packages/protocol/src/index.ts",
  },
  {
    table: "artifact_metadata",
    column: "document",
    contract: "Artifact",
    source: "packages/protocol/src/index.ts",
  },
];

export const hubDbSchema = defineDatabaseSchema({
  name: "hub.db",
  dialect: "sqlite",
  targetVersion: HUB_SCHEMA_VERSION,
  domains: {
    settings: { label: "Hub settings and credentials" },
    "publication-queue": { label: "Buffered publication queue" },
    "artifact-metadata": { label: "Recently observed artifact metadata" },
    maintenance: { label: "Database maintenance" },
  },
  steps: [hubSettingsStep, hubPublicationQueueStep, hubArtifactMetadataV4Step, ...maintenanceSteps],
  jsonContracts: [...hubJsonContracts, ...maintenanceJsonContracts],
});

export const schema = hubDbSchema;
export default hubDbSchema;
