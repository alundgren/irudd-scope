import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../packages/sqlite/src/schema.ts";

// Used only by HarnessScanStore.initialize() when an older table's CHECK constraint still mentions `guest:`.
export const DROP_LEGACY_HARNESS_SCANS_SQL = "DROP TABLE harness_scans";

export const harnessScansStep = {
  id: "desktop-harness-scans",
  domain: "harness-scans",
  additiveNoVersionBump: true,
  dataHook: "dropLegacyGuestHarnessScans",
  sqlAfter: [
    `CREATE TABLE IF NOT EXISTS harness_scans (
  machine TEXT PRIMARY KEY
    CHECK (machine = 'local' OR machine LIKE 'remote:%'),
  document TEXT NOT NULL
    CHECK (json_valid(document) AND length(document) <= 262144)
) STRICT`,
  ],
} as const;

export const harnessScansSteps = defineSchemaFragment([harnessScansStep]);

export const harnessScansJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "harness_scans",
    column: "document",
    contract: "HarnessScan",
    source: "packages/protocol/src/harnesses.ts",
  },
];
