import type { DatabaseSync } from "node:sqlite";

export type SchemaDialect = "sqlite" | "postgres";

export type SchemaDomain = {
  readonly label: string;
};

export type SchemaStep = {
  readonly id: string;
  readonly domain: string;
  readonly version?: number;
  readonly additiveNoVersionBump?: boolean;
  readonly sqlBefore?: readonly string[];
  readonly dataHook?: string;
  readonly sqlAfter?: readonly string[];
};

export type JsonContractBinding = {
  readonly table: string;
  readonly column: string;
  readonly contract: string;
  readonly source?: string;
  readonly notes?: string;
};

export type DatabaseSchema = {
  readonly name: string;
  readonly dialect: SchemaDialect;
  readonly targetVersion: number;
  readonly domains: Readonly<Record<string, SchemaDomain>>;
  readonly steps: readonly SchemaStep[];
  readonly jsonContracts?: readonly JsonContractBinding[];
};

export function defineDatabaseSchema<const T extends DatabaseSchema>(schema: T): T {
  return schema;
}

export function defineSchemaFragment<const T extends readonly SchemaStep[]>(steps: T): T {
  return steps;
}

/**
 * Replays a SQLite schema manifest onto a single `node:sqlite` connection in exact step order.
 * Skips runtime `dataHook`s, leaves connection-level pragmas (such as `foreign_keys`) to the
 * caller, and performs no filesystem side effects.
 */
export function replaySchemaSqlite(manifest: DatabaseSchema, db: Pick<DatabaseSync, "exec">): void {
  if (manifest.dialect !== "sqlite")
    throw new Error(`Expected a sqlite schema manifest, received "${manifest.dialect}".`);
  for (const step of manifest.steps) {
    for (const statement of step.sqlBefore ?? []) db.exec(statement);
    for (const statement of step.sqlAfter ?? []) db.exec(statement);
  }
}
