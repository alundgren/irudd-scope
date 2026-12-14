import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import type {
  AppCapabilitiesSnapshot,
  AppCapabilityGrantState,
  AppCapabilityLogEntry,
  CapabilityLogStatus,
  SetAppCapabilityResult,
} from "../capabilities/contract.ts";
import {
  CAPABILITIES,
  isCapabilityId,
  planCapabilityDisable,
  planCapabilityEnable,
  type CapabilityId,
} from "../capabilities/registry.ts";

export const APP_CAPABILITIES_SCHEMA_VERSION = 22;
export const CAPABILITY_LOG_MAX_PER_TAB = 1000;
const MAX_LOG_ARGS_BYTES = 2048;
const MAX_LOG_DETAIL_CHARS = 512;
const MAX_STRING_CHARS = 256;
const SENSITIVE_KEY =
  /(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential)/i;
const TOKEN_COUNT_KEY = /^(prompt|completion|total)_?tokens$/i;
const URL_KEY = /(url|href|uri|link)/i;
const OPAQUE_URL_SCHEME = /^(javascript|data|mailto|blob|file):/i;

/**
 * Strips embedded credentials (userinfo), query strings, and fragments from URLs
 * before persistence in `app_capability_log`.
 */
export function sanitizeUrlForLog(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin !== "null" || trimmed.includes("://")) {
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      return parsed.href;
    }
    return `${parsed.protocol}[redacted]`;
  } catch {
    const withoutSuffix = trimmed.replace(/[?#][\s\S]*$/, "");
    return withoutSuffix.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]*@/, "$1");
  }
}

type Database = {
  sql: SqliteClient.SqliteClient;
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
};

type GrantRow = {
  capability: string;
  enabled: number;
  config: string;
  updated_at: number;
};

type LogRow = {
  id: number;
  tab_id: string;
  created_at: number;
  actor: string;
  capability: string;
  method: string;
  args: string;
  duration_ms: number;
  status: CapabilityLogStatus;
  detail: string | null;
  cause_id: string | null;
};

function sanitizeValue(value: unknown, depth: number, keyName?: string): unknown {
  if (depth > 6) return "[truncated]";
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const cleaned =
      (keyName && URL_KEY.test(keyName)) ||
      value.includes("://") ||
      OPAQUE_URL_SCHEME.test(value.trim())
        ? sanitizeUrlForLog(value)
        : value;
    return cleaned.length > MAX_STRING_CHARS ? `${cleaned.slice(0, MAX_STRING_CHARS)}…` : cleaned;
  }
  if (ArrayBuffer.isView(value)) {
    return { byteLength: value.byteLength };
  }
  if (value instanceof ArrayBuffer) {
    return { byteLength: value.byteLength };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value).slice(0, 30)) {
      const redact =
        SENSITIVE_KEY.test(key) && !(typeof entry === "number" && TOKEN_COUNT_KEY.test(key));
      out[key] = redact ? "[redacted]" : sanitizeValue(entry, depth + 1, key);
    }
    return out;
  }
  return typeof value === "symbol" ? value.toString() : null;
}

/** Sanitizes and bounds capability call arguments for persistence in `app_capability_log`. */
export function sanitizeCapabilityArgs(value: unknown): string {
  const sanitized = sanitizeValue(value, 0);
  const serialized = JSON.stringify(sanitized ?? null);
  if (new TextEncoder().encode(serialized).byteLength <= MAX_LOG_ARGS_BYTES) return serialized;
  return JSON.stringify({ truncated: true, preview: serialized.slice(0, 512) });
}

function sanitizeDetail(detail: string | null | undefined): string | null {
  if (!detail) return null;
  return detail.length > MAX_LOG_DETAIL_CHARS ? detail.slice(0, MAX_LOG_DETAIL_CHARS) : detail;
}

function snapshotFromRows(tabId: string, rows: readonly GrantRow[]): AppCapabilitiesSnapshot {
  const saved = new Map<CapabilityId, GrantRow>();
  for (const row of rows) {
    if (isCapabilityId(row.capability)) saved.set(row.capability, row);
  }
  const grants = {} as Record<CapabilityId, AppCapabilityGrantState>;
  for (const def of CAPABILITIES) {
    const row = saved.get(def.id);
    if (row) {
      grants[def.id] = {
        enabled: row.enabled === 1,
        config: JSON.parse(row.config) as Record<string, unknown>,
        updatedAt: row.updated_at,
      };
    } else {
      grants[def.id] = {
        enabled: def.defaultOn,
        config: {},
        updatedAt: null,
      };
    }
  }
  return { tabId, grants };
}

function enabledSet(snapshot: AppCapabilitiesSnapshot): Set<CapabilityId> {
  const result = new Set<CapabilityId>();
  for (const def of CAPABILITIES) {
    if (snapshot.grants[def.id].enabled) result.add(def.id);
  }
  return result;
}

function mapLogRow(row: LogRow): AppCapabilityLogEntry {
  return {
    id: row.id,
    tabId: row.tab_id,
    createdAt: row.created_at,
    actor: row.actor,
    capability: row.capability,
    method: row.method,
    args: JSON.parse(row.args) as unknown,
    durationMs: row.duration_ms,
    status: row.status,
    detail: row.detail,
    causeId: row.cause_id,
  };
}

export function createAppCapabilitiesTables(sql: SqliteClient.SqliteClient) {
  return sql.withTransaction(
    Effect.gen(function* () {
      const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      const existing = yield* sql<{
        name: string;
      }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_capabilities'`;
      if (user_version >= APP_CAPABILITIES_SCHEMA_VERSION && existing.length > 0) return;

      yield* sql`CREATE TABLE IF NOT EXISTS app_capabilities (
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        capability TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        config TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config) AND json_type(config) = 'object'),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tab_id, capability)
      ) STRICT`;
      yield* sql`CREATE TABLE IF NOT EXISTS app_capability_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        capability TEXT NOT NULL,
        method TEXT NOT NULL,
        args TEXT NOT NULL DEFAULT 'null' CHECK (json_valid(args)),
        duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
        status TEXT NOT NULL CHECK (status IN ('ok', 'denied', 'error')),
        detail TEXT,
        cause_id TEXT
      ) STRICT`;
      yield* sql`CREATE INDEX IF NOT EXISTS app_capability_log_tab_id_idx
        ON app_capability_log(tab_id, id DESC)`;
      if (user_version < APP_CAPABILITIES_SCHEMA_VERSION) {
        yield* sql`PRAGMA user_version = ${sql.literal(String(APP_CAPABILITIES_SCHEMA_VERSION))}`;
      }
    }),
  );
}

export class AppCapabilityStore {
  private readonly logListeners = new Set<(entry: AppCapabilityLogEntry) => void>();

  constructor(private readonly database: Database) {}

  initialize(): Promise<void> {
    return this.database.run(createAppCapabilitiesTables(this.database.sql));
  }

  onLog(listener: (entry: AppCapabilityLogEntry) => void): () => void {
    this.logListeners.add(listener);
    return () => {
      this.logListeners.delete(listener);
    };
  }

  async readGrants(tabId: string): Promise<AppCapabilitiesSnapshot> {
    const { sql, run } = this.database;
    const rows = await run(
      sql<GrantRow>`SELECT capability, enabled, config, updated_at FROM app_capabilities WHERE tab_id = ${tabId}`,
    );
    return snapshotFromRows(tabId, rows);
  }

  async isEnabled(tabId: string, capability: CapabilityId): Promise<boolean> {
    const snapshot = await this.readGrants(tabId);
    return snapshot.grants[capability].enabled;
  }

  /**
   * Toggles a capability grant for an app tab with dependency enforcement.
   * Enabling automatically enables transitive `requires`; disabling either refuses
   * naming dependents or disables them together when `cascade` is true.
   */
  setGrant({
    tabId,
    capability,
    enabled,
    config,
    cascade,
  }: {
    tabId: string;
    capability: CapabilityId;
    enabled: boolean;
    config?: Record<string, unknown>;
    cascade?: boolean;
  }): Promise<SetAppCapabilityResult> {
    const { sql, run } = this.database;
    return run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [tabRow] = yield* sql<{
            id: string;
          }>`SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
          if (!tabRow) return yield* Effect.fail(new Error("This app tab is no longer open."));

          const rows =
            yield* sql<GrantRow>`SELECT capability, enabled, config, updated_at FROM app_capabilities WHERE tab_id = ${tabId}`;
          const current = snapshotFromRows(tabId, rows);
          const currentEnabled = enabledSet(current);
          const now = Date.now();

          if (enabled) {
            const plan = planCapabilityEnable(capability, currentEnabled);
            const targets = new Set<CapabilityId>([...plan.toEnable, capability]);
            for (const target of targets) {
              const nextConfig =
                target === capability && config !== undefined
                  ? config
                  : current.grants[target].config;
              yield* sql`INSERT INTO app_capabilities(tab_id, capability, enabled, config, updated_at)
                VALUES (${tabId}, ${target}, 1, ${JSON.stringify(nextConfig)}, ${now})
                ON CONFLICT(tab_id, capability) DO UPDATE SET
                  enabled = 1,
                  config = excluded.config,
                  updated_at = excluded.updated_at`;
            }
            const nextRows =
              yield* sql<GrantRow>`SELECT capability, enabled, config, updated_at FROM app_capabilities WHERE tab_id = ${tabId}`;
            return {
              ok: true as const,
              snapshot: snapshotFromRows(tabId, nextRows),
              autoEnabled: plan.autoEnabled,
              disabled: [],
            };
          }

          const plan = planCapabilityDisable(capability, currentEnabled, { cascade });
          if (!plan.ok) {
            return {
              ok: false as const,
              blockedBy: plan.blockedBy,
              error: plan.message,
            };
          }

          const targets = new Set<CapabilityId>([...plan.toDisable, capability]);
          for (const target of targets) {
            const nextConfig =
              target === capability && config !== undefined
                ? config
                : current.grants[target].config;
            yield* sql`INSERT INTO app_capabilities(tab_id, capability, enabled, config, updated_at)
              VALUES (${tabId}, ${target}, 0, ${JSON.stringify(nextConfig)}, ${now})
              ON CONFLICT(tab_id, capability) DO UPDATE SET
                enabled = 0,
                config = excluded.config,
                updated_at = excluded.updated_at`;
          }
          const nextRows =
            yield* sql<GrantRow>`SELECT capability, enabled, config, updated_at FROM app_capabilities WHERE tab_id = ${tabId}`;
          return {
            ok: true as const,
            snapshot: snapshotFromRows(tabId, nextRows),
            autoEnabled: [],
            disabled: plan.toDisable,
          };
        }),
      ),
    );
  }

  /**
   * Appends one entry to `app_capability_log` and trims the tab's log to the latest
   * `CAPABILITY_LOG_MAX_PER_TAB` entries in one transaction. Silently ignores tabs
   * that are already deleted.
   */
  async recordLog({
    tabId,
    actor,
    capability,
    method,
    args,
    durationMs,
    status,
    detail,
    causeId,
  }: {
    tabId: string;
    actor: string;
    capability: string;
    method: string;
    args?: unknown;
    durationMs: number;
    status: CapabilityLogStatus;
    detail?: string | null;
    causeId?: string | null;
  }): Promise<void> {
    const { sql, run } = this.database;
    const now = Date.now();
    const boundedDuration = Math.max(0, Math.round(durationMs));
    const safeArgs = sanitizeCapabilityArgs(args);
    const safeDetail = sanitizeDetail(detail);
    const inserted = await run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [exists] = yield* sql<{
            id: string;
          }>`SELECT id FROM live_tabs WHERE id = ${tabId}`;
          if (!exists) return null;
          const [row] = yield* sql<LogRow>`INSERT INTO app_capability_log(
              tab_id, created_at, actor, capability, method, args, duration_ms, status, detail, cause_id
            ) VALUES (
              ${tabId}, ${now}, ${actor}, ${capability}, ${method}, ${safeArgs},
              ${boundedDuration}, ${status}, ${safeDetail}, ${causeId ?? null}
            ) RETURNING id, tab_id, created_at, actor, capability, method, args, duration_ms, status, detail, cause_id`;
          yield* sql`DELETE FROM app_capability_log
            WHERE tab_id = ${tabId}
              AND id <= (
                SELECT id FROM app_capability_log
                WHERE tab_id = ${tabId}
                ORDER BY id DESC
                LIMIT 1 OFFSET ${CAPABILITY_LOG_MAX_PER_TAB}
              )`;
          return row ? mapLogRow(row) : null;
        }),
      ),
    );
    if (inserted) {
      for (const listener of this.logListeners) {
        try {
          listener(inserted);
        } catch {
          // Isolate listener errors.
        }
      }
    }
  }

  async readLog(tabId: string, limit = 200): Promise<AppCapabilityLogEntry[]> {
    const { sql, run } = this.database;
    const bounded = Math.max(1, Math.min(CAPABILITY_LOG_MAX_PER_TAB, Math.floor(limit)));
    const rows = await run(
      sql<LogRow>`SELECT id, tab_id, created_at, actor, capability, method, args, duration_ms, status, detail, cause_id
        FROM app_capability_log
        WHERE tab_id = ${tabId}
        ORDER BY id DESC
        LIMIT ${bounded}`,
    );
    return rows.map(mapLogRow);
  }
}
