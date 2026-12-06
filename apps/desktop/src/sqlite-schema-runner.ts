import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";

/** Executes ordered SQL statements from a `*.db-schema.ts` step on an Effect SQLite client. */
export function runSqlStatements(
  sql: SqliteClient.SqliteClient,
  statements: readonly string[] | undefined,
) {
  return Effect.gen(function* () {
    for (const statement of statements ?? []) yield* sql.unsafe(statement);
  });
}
