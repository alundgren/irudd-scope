import type { SqliteClient } from "@effect/sql-sqlite-node";

type Sql = SqliteClient.SqliteClient;

/**
 * Every column that can point at a stored blob. A `tab_blobs` row keeps a blob alive for
 * its tab, and deleting that row also deletes the artifact that uses it, so each cleanup
 * must check all of these. A new kind of reference is added here and nowhere else.
 */
const BLOB_REFERENCES = [
  { table: "artifacts", column: "blob_id" },
  { table: "publications", column: "checkpoint_blob" },
  { table: "publications", column: "operation_blob" },
  { table: "canvas_blobs", column: "blob_id" },
] as const;

const TAB_BLOB_UNUSED = BLOB_REFERENCES.map(
  ({ table, column }) =>
    `NOT EXISTS (SELECT 1 FROM ${table} WHERE ${table}.tab_id = tab_blobs.tab_id AND ${table}.${column} = tab_blobs.blob_id)`,
).join(" AND ");

const USED_BLOB_IDS = BLOB_REFERENCES.map(
  ({ table, column }) => `SELECT ${column} FROM ${table} WHERE ${column} IS NOT NULL`,
).join(" UNION ");

/**
 * Drops a tab's hold on each blob that nothing in the tab uses once its grace period has
 * passed. `until` is the latest `staged_until` that counts as passed; 0 selects only the
 * holds that never had a grace period. Without `tabId` every tab is cleaned.
 */
export function releaseUnusedTabBlobs(sql: Sql, until: number, tabId?: string) {
  const conditions = [sql`staged_until <= ${until}`, sql.literal(TAB_BLOB_UNUSED)];
  if (tabId !== undefined) conditions.unshift(sql`tab_id = ${tabId}`);
  return sql`DELETE FROM tab_blobs WHERE ${sql.and(conditions)}`;
}

/** The total size of the blobs that nothing uses any more. */
export function unusedBlobBytes(sql: Sql) {
  return sql<{
    bytes: number;
  }>`SELECT coalesce(sum(length(content)), 0) AS bytes FROM blobs WHERE id NOT IN (${sql.literal(USED_BLOB_IDS)})`;
}
