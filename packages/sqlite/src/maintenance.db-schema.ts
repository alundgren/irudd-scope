import { defineSchemaFragment, type JsonContractBinding } from "./schema.ts";

export const maintenanceStep = {
  id: "sqlite-maintenance",
  domain: "maintenance",
  additiveNoVersionBump: true,
  sqlBefore: [
    "CREATE TABLE IF NOT EXISTS maintenance (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
  ],
} as const;

export const maintenanceSteps = defineSchemaFragment([maintenanceStep]);

export const maintenanceJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "maintenance",
    column: "value",
    contract: "DatabaseShrink | ISO8601Timestamp",
    source: "packages/protocol/src/maintenance.ts",
    notes:
      "Keyed maintenance rows: 'last_receipt' holds DatabaseShrink JSON; 'last_success' holds an ISO-8601 timestamp string.",
  },
];
