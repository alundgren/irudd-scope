import { defineSchemaFragment } from "../../../../packages/sqlite/src/schema.ts";

export const folderTabsStep = {
  id: "folder-tabs",
  domain: "folder-tabs",
  additiveNoVersionBump: true,
  sqlBefore: [
    `CREATE TABLE IF NOT EXISTS folder_tabs (
  machine_id TEXT NOT NULL, path TEXT NOT NULL,
  tab_id TEXT NOT NULL UNIQUE REFERENCES live_tabs(id) ON DELETE CASCADE,
  PRIMARY KEY(machine_id, path)
) STRICT`,
  ],
} as const;

export const folderTabSteps = defineSchemaFragment([folderTabsStep]);
