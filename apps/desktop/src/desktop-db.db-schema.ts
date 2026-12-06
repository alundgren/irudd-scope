import {
  defineDatabaseSchema,
  type JsonContractBinding,
} from "../../../packages/sqlite/src/schema.ts";
import {
  maintenanceJsonContracts,
  maintenanceSteps,
} from "../../../packages/sqlite/src/maintenance.db-schema.ts";
import { harnessScansJsonContracts, harnessScansSteps } from "./harness-scans.db-schema.ts";
import { voiceJsonContracts, voiceSteps } from "./voice/voice.db-schema.ts";

export const DESKTOP_SCHEMA_VERSION = 7;

export const preferencesStep = {
  id: "desktop-preferences",
  domain: "preferences",
  additiveNoVersionBump: true,
  sqlBefore: [
    `CREATE TABLE IF NOT EXISTS preferences (
  name TEXT PRIMARY KEY, document TEXT NOT NULL CHECK (json_valid(document))
) STRICT`,
  ],
  dataHook: "importLegacyPreferencesAndWorkspace",
} as const;

export const desktopV7Step = {
  id: "desktop-v7",
  domain: "preferences",
  version: DESKTOP_SCHEMA_VERSION,
  sqlBefore: [
    "DROP TABLE IF EXISTS guest_tabs",
    "DROP TABLE IF EXISTS guest_catalogs",
    "DROP TABLE IF EXISTS guest_recovery",
    "DROP TABLE IF EXISTS guest_folder_routes",
  ],
  dataHook: "removeGuestPreferences",
  sqlAfter: [`PRAGMA user_version = ${DESKTOP_SCHEMA_VERSION}`],
} as const;

export const retroConfigurationReceiptsStep = {
  id: "desktop-retro-configuration-receipts",
  domain: "preferences",
  additiveNoVersionBump: true,
  sqlBefore: [
    "CREATE TABLE IF NOT EXISTS retro_configuration_receipts(request_id TEXT PRIMARY KEY,payload TEXT NOT NULL,document TEXT NOT NULL CHECK(json_valid(document))) STRICT",
  ],
} as const;

export const librarianReceiptsStep = {
  id: "desktop-librarian-receipts",
  domain: "preferences",
  additiveNoVersionBump: true,
  sqlBefore: [
    "CREATE TABLE IF NOT EXISTS librarian_receipts(request_id TEXT PRIMARY KEY,payload TEXT NOT NULL,document TEXT NOT NULL CHECK(json_valid(document))) STRICT",
  ],
} as const;

const desktopPreferenceJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "preferences",
    column: "document",
    contract: "DesktopPreferenceDocument",
    source: "apps/desktop/src/desktop-store.ts",
    notes:
      "Keyed preference documents: settings, workspace, workspace_layout, remotes, memory, librarian, librarian-memory-recovery, retro-configuration, folder-operations-v1, windows-credentials, card-chat, card-chat-program, and canvas-card-toolbar.",
  },
  {
    table: "retro_configuration_receipts",
    column: "document",
    contract: "RetroConfiguration",
    source: "packages/protocol/src/retro.ts",
  },
  {
    table: "librarian_receipts",
    column: "document",
    contract: "LibrarianReply",
    source: "packages/protocol/src/librarian.ts",
  },
];

export const desktopDbSchema = defineDatabaseSchema({
  name: "desktop.db",
  dialect: "sqlite",
  targetVersion: DESKTOP_SCHEMA_VERSION,
  domains: {
    "harness-scans": { label: "Harness scans" },
    preferences: { label: "Desktop preferences and receipts" },
    voice: { label: "Speech requests" },
    maintenance: { label: "Database maintenance" },
  },
  steps: [
    ...harnessScansSteps,
    preferencesStep,
    ...voiceSteps,
    desktopV7Step,
    retroConfigurationReceiptsStep,
    librarianReceiptsStep,
    ...maintenanceSteps,
  ],
  jsonContracts: [
    ...harnessScansJsonContracts,
    ...desktopPreferenceJsonContracts,
    ...voiceJsonContracts,
    ...maintenanceJsonContracts,
  ],
});

export const schema = desktopDbSchema;
export default desktopDbSchema;
