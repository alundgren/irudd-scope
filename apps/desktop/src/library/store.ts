import { readPlan, settlePlan } from "@irudd-scope/protocol/plan";
import { upgradePlanDocuments } from "./plan-upgrade.ts";
import { CANVAS_TAB_FK_SCHEMA_VERSION, CanvasStore } from "./canvas-store.ts";
import { CHAT_SCHEMA_VERSION, CardChatStore } from "./card-chat-store.ts";
import { PromptDraft } from "../plugins/prompts/contract.ts";
import { PromptStore } from "./prompt-store.ts";
import { RetroStore, initializeRetroTab } from "./retro-store.ts";
import { PullRequestStore, initializePullRequestsTab } from "./pull-request-store.ts";
import {
  GITHUB_WORKSPACE_SCHEMA_VERSION,
  GitHubWorkspaceStore,
  clearGitHubWorkspaceSyncing,
  initializeGitHubWorkspaceTab,
} from "./github-workspace-store.ts";
import { DatabaseMaintenance } from "@irudd-scope/sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, chmod, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect, ManagedRuntime } from "effect";
import { SqliteClient } from "@effect/sql-sqlite-node";
import {
  Artifact,
  ArtifactWrite,
  type LiveEvent,
  Revision,
  BlobId,
  MAX_CONTENT_BYTES,
  ScopeError,
  decode,
  validateArtifactContent,
} from "@irudd-scope/protocol";
import {
  canTrashTab,
  createsPermanentTab,
  isAlwaysPermanentTab,
  isBuiltinTab,
  tabCategory,
} from "../plugins/registry.ts";
import { Tab, Uuid, tabArtifactId } from "../workspace/contract.ts";
import {
  EMPTY_TRASH_SUMMARY,
  TEMPORARY_RETENTION_MS,
  TRASH_RETENTION_MS,
  type RetainedTab,
  type RetentionSnapshot,
  type TrashEntry,
} from "../workspace/retention.ts";
import { SketchpadDraft } from "../plugins/sketchpad/contract.ts";
import {
  createFolderTabs,
  findFolderTab,
  openFolderTab,
  staleFolderTab,
} from "./folder-tab-store.ts";
import { createAppTab, promotePrototypeToApp } from "./app-tab-store.ts";
import { APP_CAPABILITIES_SCHEMA_VERSION, AppCapabilityStore } from "./app-capability-store.ts";
import {
  APP_VFS_SCHEMA_VERSION,
  APP_VFS_VOLUME_SCHEMA_VERSION,
  AppVfsStore,
  LIVE_VOLUME_ID,
} from "./app-vfs-store.ts";
import { APP_MIGRATIONS_SCHEMA_VERSION, AppMigrationStore } from "./app-migration-store.ts";
import { FolderIdentity } from "@irudd-scope/protocol/folder";
import type { FolderSelection } from "../plugins/folder/contract.ts";

// A document tab may become an app tab when its artifact kind does, such as HTML
// republished as a pull request inbox. Built-in and app tabs never change type.
function assertTabTypeAllowed(saved: Tab, next: Tab, artifactKind?: string): void {
  if (saved.type === next.type) return;
  if (
    tabCategory(saved) !== "document" ||
    (tabCategory(next) !== "document" && next.type !== artifactKind)
  )
    throw new Error("The type of a built-in or app tab cannot change.");
}

const artifactKind = (sql: SqliteClient.SqliteClient, id: string | undefined) =>
  Effect.gen(function* () {
    if (!id) return undefined;
    const [row] = yield* sql<{
      kind: string;
    }>`SELECT json_extract(document, '$.kind') AS kind FROM artifacts WHERE id = ${id}`;
    return row?.kind;
  });

const databaseRuntime = (filename: string) => ManagedRuntime.make(SqliteClient.layer({ filename }));

export const UPLOAD_GRACE_MS = 15 * 60_000;
export type LiveTab = {
  id: string;
  artifact_id: string | null;
  opened: number;
  document: string | null;
  position: number;
  permanent: number;
  last_visible_at: number;
  trashed_at: number | null;
};

export class ArtifactStore {
  maintenance!: DatabaseMaintenance;
  prompts!: PromptStore;
  retros!: RetroStore;
  pullRequests!: PullRequestStore;
  githubWorkspaces!: GitHubWorkspaceStore;
  canvases!: CanvasStore;
  chats!: CardChatStore;
  appCapabilities!: AppCapabilityStore;
  appVfs!: AppVfsStore;
  appMigrations!: AppMigrationStore;
  onChanged: (event: LiveEvent) => void = () => {};
  private readonly listeners = new Set<(event?: LiveEvent) => void>();
  subscribe(listener: (event?: LiveEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private pendingMutations = Promise.resolve();
  private constructor(
    private readonly runtime: ReturnType<typeof databaseRuntime>,
    private readonly sql: SqliteClient.SqliteClient,
    readonly filename: string,
    private readonly checkpoint: (point: string) => Promise<void>,
  ) {}

  static async open(
    directory: string,
    checkpoint: (point: string) => Promise<void> = async () => {},
  ): Promise<ArtifactStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const filename = join(directory, "scope.db");
    const runtime = databaseRuntime(filename);
    try {
      const sql = await runtime.runPromise(SqliteClient.SqliteClient);
      await chmod(filename, 0o600);
      await runtime.runPromise(sql`PRAGMA foreign_keys = ON`);
      await runtime.runPromise(sql`PRAGMA busy_timeout = 50`);
      const store = new ArtifactStore(runtime, sql, filename, checkpoint);
      await store.initialize(directory);
      await store.initializeLifecycle();
      await store.initializeNames();
      await store.initializeRetention();
      await store.run(createFolderTabs(sql));
      store.retros = new RetroStore({
        sql,
        run: (effect) => store.run(effect),
        mutate: (effect, events) => store.mutate(effect, events),
      });

      store.pullRequests = new PullRequestStore({
        sql,
        run: (effect) => store.run(effect),
        mutate: (effect, events) => store.mutate(effect, events),
      });
      await store.pullRequests.initialize();
      await store.initializePublicationHistory();
      await store.initializePullRequestsAppState();
      await store.initializePullRequestAppState();
      await store.retros.initialize();
      await store.initializeBuiltinPullRequests();
      store.prompts = new PromptStore({
        sql,
        run: (effect) => store.run(effect),
        mutate: (effect, events) => store.mutate(effect, events),
      });
      await store.prompts.initialize();
      await store.removePlanFeedback();
      await store.convertLegacyPlans();
      await store.pullRequests.recoverInterruptedSync();
      await store.removeGuestSharing();
      await store.run(upgradePlanDocuments(sql));
      // Runs after the plan upgrade, which skips databases already at a later schema version.
      store.canvases = new CanvasStore({
        sql,
        run: (effect) => store.run(effect),
        mutate: (effect, events) => store.mutate(effect, events),
        onCardCommittedInTx: (txSql, event) =>
          store.appMigrations ? store.appMigrations.syncMatchedCodeInTx(txSql, event) : Effect.void,
      });
      await store.canvases.initialize();
      store.chats = new CardChatStore({ sql, run: (effect) => store.run(effect) });
      await store.chats.initialize();
      store.githubWorkspaces = new GitHubWorkspaceStore({
        sql,
        run: (effect) => store.run(effect),
        mutate: (effect, events) => store.mutate(effect, events),
      });
      await store.githubWorkspaces.initialize();
      await store.githubWorkspaces.recoverInterruptedSync();
      store.appCapabilities = new AppCapabilityStore({ sql, run: (effect) => store.run(effect) });
      await store.appCapabilities.initialize();
      store.appVfs = new AppVfsStore({ sql, run: (effect) => store.run(effect) });
      await store.appVfs.initialize();
      store.appMigrations = new AppMigrationStore(
        { sql, run: (effect) => store.run(effect) },
        store.appVfs,
        store.canvases,
      );
      await store.appMigrations.initialize();
      await store.canvases.migrateForeignKeys();
      await store.appVfs.migrateToVolumes();
      store.maintenance = new DatabaseMaintenance(filename, "scope.db", () => store.reclaim());
      return store;
    } catch (error) {
      await runtime.dispose();
      throw error;
    }
  }

  private async run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    await this.maintenance?.idle();
    return this.runtime.runPromise(effect);
  }

  private mutate<A, E>(
    effect: Effect.Effect<A, E>,
    event: (result: A) => LiveEvent | LiveEvent[],
  ): Promise<A> {
    const task = this.pendingMutations.then(async () => {
      const result = await this.run(effect);
      const events = event(result);
      for (const item of Array.isArray(events) ? events : [events]) {
        this.onChanged(item);
        for (const listener of this.listeners) listener(item);
      }
      return result;
    });
    this.pendingMutations = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  private async initializePullRequestsAppState(): Promise<void> {
    const sql = this.sql;
    const [{ user_version }] = await this.run(sql<{ user_version: number }>`PRAGMA user_version`);
    if (user_version >= 9) return;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`ALTER TABLE pull_requests_state ADD COLUMN app_state TEXT NOT NULL DEFAULT '{"version":0,"value":{}}' CHECK(json_valid(app_state))`;
          yield* sql`PRAGMA user_version = 9`;
        }),
      ),
    );
  }

  private async initializePullRequestAppState(): Promise<void> {
    const sql = this.sql;
    const [{ user_version }] = await this.run(sql<{ user_version: number }>`PRAGMA user_version`);
    if (user_version >= 10) return;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE pull_requests_pr_state(tab_id TEXT NOT NULL, node_id TEXT NOT NULL, state TEXT NOT NULL CHECK(json_valid(state)), PRIMARY KEY(tab_id, node_id), FOREIGN KEY(tab_id, node_id) REFERENCES pull_requests_current(tab_id, node_id) ON DELETE CASCADE) STRICT`;
          yield* sql`PRAGMA user_version = 10`;
        }),
      ),
    );
  }

  private async initializePublicationHistory(): Promise<void> {
    const sql = this.sql;
    const [{ user_version }] = await this.run(sql<{ user_version: number }>`PRAGMA user_version`);
    if (user_version >= 8) return;
    // Keep schema 8 and its retained bytes readable without the publication service.
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE publications(tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, provider TEXT NOT NULL CHECK(provider IN ('claude', 'sites')), checkpoint TEXT CHECK(checkpoint IS NULL OR json_valid(checkpoint)), operation TEXT CHECK(operation IS NULL OR json_valid(operation)), checkpoint_blob TEXT, operation_blob TEXT, PRIMARY KEY(tab_id, provider), FOREIGN KEY(tab_id, checkpoint_blob) REFERENCES tab_blobs(tab_id, blob_id) ON DELETE CASCADE, FOREIGN KEY(tab_id, operation_blob) REFERENCES tab_blobs(tab_id, blob_id) ON DELETE CASCADE) STRICT`;
          yield* sql`CREATE UNIQUE INDEX publication_operations ON publications(tab_id, json_extract(operation, '$.operationId')) WHERE operation IS NOT NULL`;
          yield* sql`PRAGMA user_version = 8`;
        }),
      ),
    );
  }

  private async initialize(directory: string): Promise<void> {
    const sql = this.sql;
    const [{ user_version: version }] = await this.run(
      sql<{ user_version: number }>`PRAGMA user_version`,
    );
    if (
      version >
      Math.max(
        CHAT_SCHEMA_VERSION,
        GITHUB_WORKSPACE_SCHEMA_VERSION,
        APP_CAPABILITIES_SCHEMA_VERSION,
        APP_VFS_SCHEMA_VERSION,
        APP_VFS_VOLUME_SCHEMA_VERSION,
        APP_MIGRATIONS_SCHEMA_VERSION,
        CANVAS_TAB_FK_SCHEMA_VERSION,
      )
    )
      throw new Error("The artifact database requires a newer Scope version.");
    if (version >= 2) return;

    const legacyDirectory = join(directory, "blobs");
    const paths: { id: string; path: string }[] = [];
    const directories = await readdir(legacyDirectory, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
      },
    );
    for (const prefix of directories) {
      if (!prefix.isDirectory() || !/^[a-f0-9]{2}$/.test(prefix.name))
        throw new Error("Unexpected file in the legacy artifact store. Migration stopped.");
      for (const entry of await readdir(join(legacyDirectory, prefix.name), {
        withFileTypes: true,
      })) {
        if (
          !entry.isFile() ||
          !/^[a-f0-9]{64}$/.test(entry.name) ||
          !entry.name.startsWith(prefix.name)
        )
          throw new Error("Unexpected file in the legacy artifact store. Migration stopped.");
        paths.push({ id: entry.name, path: join(legacyDirectory, prefix.name, entry.name) });
      }
    }

    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK (revision > 0),
        document TEXT NOT NULL CHECK (json_valid(document))
      ) STRICT`;
          yield* sql`CREATE TABLE IF NOT EXISTS blobs (
        id TEXT PRIMARY KEY,
        content BLOB NOT NULL CHECK (length(content) <= 33554432)
      ) STRICT`;
          for (const entry of paths) {
            const bytes = yield* Effect.promise(() => readFile(entry.path));
            if (
              bytes.length > MAX_CONTENT_BYTES ||
              createHash("sha256").update(bytes).digest("hex") !== entry.id
            )
              return yield* Effect.fail(
                new Error("Legacy artifact content failed verification. Migration stopped."),
              );
            yield* sql`INSERT INTO blobs(id, content) VALUES (${entry.id}, ${bytes}) ON CONFLICT(id) DO NOTHING`;
          }
          const records = yield* sql<{ document: string }>`SELECT document FROM artifacts`;
          for (const record of records) {
            const artifact = decode(Artifact, JSON.parse(record.document));
            const [blob] = yield* sql<{
              size: number;
            }>`SELECT length(content) AS size FROM blobs WHERE id = ${artifact.blob}`;
            if (!blob || blob.size !== artifact.size)
              return yield* Effect.fail(
                new Error("Legacy artifact content is missing or incomplete. Migration stopped."),
              );
          }
          yield* sql`PRAGMA user_version = 2`;
        }),
      ),
    );

    // Only verified content is removed, after the database transaction commits.
    await rm(legacyDirectory, { recursive: true, force: true });
    await rm(join(directory, "tmp"), { recursive: true, force: true });
  }

  private async initializeLifecycle(): Promise<void> {
    const sql = this.sql;
    const [{ user_version: version }] = await this.run(
      sql<{ user_version: number }>`PRAGMA user_version`,
    );
    if (version >= 3) return;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE live_tabs (
        id TEXT PRIMARY KEY, artifact_id TEXT, opened INTEGER NOT NULL CHECK (opened IN (0, 1)),
        document TEXT CHECK (document IS NULL OR json_valid(document)), position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) STRICT`;
          yield* sql`CREATE INDEX live_tabs_artifact ON live_tabs(artifact_id)`;
          yield* sql`CREATE TABLE lifecycle (name TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT`;
          yield* sql`CREATE TABLE tab_blobs (
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
        blob_id TEXT NOT NULL REFERENCES blobs(id), staged_until INTEGER NOT NULL,
        PRIMARY KEY(tab_id, blob_id)
      ) STRICT`;
          yield* sql`CREATE INDEX tab_blobs_blob ON tab_blobs(blob_id)`;
          yield* sql`CREATE TABLE tab_drafts (
        tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE,
        document TEXT NOT NULL CHECK (json_valid(document))
      ) STRICT`;
          yield* sql`CREATE TABLE artifacts_next (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision > 0),
        document TEXT NOT NULL CHECK (json_valid(document)),
        tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, blob_id TEXT NOT NULL,
        FOREIGN KEY(tab_id, blob_id) REFERENCES tab_blobs(tab_id, blob_id) ON DELETE CASCADE
      ) STRICT`;
          const rows = yield* sql<{
            id: string;
            revision: number;
            document: string;
          }>`SELECT * FROM artifacts`;
          for (const row of rows) {
            const tabId = randomUUID();
            const artifact = decode(Artifact, JSON.parse(row.document));

            yield* sql`INSERT INTO live_tabs(id, artifact_id, opened, created_at) VALUES (${tabId}, ${row.id}, 0, ${Date.now()})`;
            yield* sql`INSERT INTO tab_blobs VALUES (${tabId}, ${artifact.blob}, 0)`;
            yield* sql`INSERT INTO artifacts_next VALUES (${row.id}, ${row.revision}, ${row.document}, ${tabId}, ${artifact.blob})`;
          }
          yield* sql`DROP TABLE artifacts`;
          yield* sql`ALTER TABLE artifacts_next RENAME TO artifacts`;
          yield* sql`CREATE INDEX artifacts_content ON artifacts(tab_id, blob_id)`;
          yield* sql`DELETE FROM blobs WHERE id NOT IN (SELECT blob_id FROM tab_blobs)`;
          yield* sql`CREATE TRIGGER remove_unused_blob AFTER DELETE ON tab_blobs BEGIN
        DELETE FROM blobs WHERE id = OLD.blob_id AND NOT EXISTS (SELECT 1 FROM tab_blobs WHERE blob_id = OLD.blob_id);
      END`;
          yield* sql`INSERT INTO lifecycle VALUES ('revision_floor', 1)`;
          yield* sql`INSERT INTO lifecycle SELECT 'max_revision', coalesce(max(revision), 0) FROM artifacts`;
          yield* sql`PRAGMA user_version = 3`;
        }),
      ),
    );
  }

  private async initializeNames(): Promise<void> {
    const sql = this.sql;
    const [{ user_version }] = await this.run(sql<{ user_version: number }>`PRAGMA user_version`);
    if (user_version >= 4) return;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS artifacts_name ON artifacts(json_extract(document, '$.name')) WHERE json_extract(document, '$.name') IS NOT NULL`;
          yield* sql`PRAGMA user_version = 4`;
        }),
      ),
    );
  }

  // Plans used to keep every revision plus feedback comments, screenshots and
  // agent responses. The HTML-only format removed those tables; keep that
  // upgrade before converting the remaining legacy artifacts to HTML tabs.
  private async removePlanFeedback(): Promise<void> {
    const sql = this.sql;
    const [{ user_version }] = await this.run(sql<{ user_version: number }>`PRAGMA user_version`);
    if (user_version >= 15) return;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DROP TABLE IF EXISTS plan_drafts`;
          yield* sql`DROP TABLE IF EXISTS plan_receipts`;
          yield* sql`DROP TABLE IF EXISTS plan_records`;
          yield* sql`DROP TABLE IF EXISTS plan_images`;
          yield* sql`DROP TABLE IF EXISTS plan_revisions`;
          yield* sql`DROP TABLE IF EXISTS plan_state`;
          yield* sql`PRAGMA user_version = 15`;
        }),
      ),
    );
  }

  // Sharing tabs with another desktop kept change receipts and a version counter
  // updated by triggers on every tab and artifact write. The counter column stays
  // in upgraded databases so an older Scope can still open them at schema 17.
  private async removeGuestSharing(): Promise<void> {
    const sql = this.sql;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DROP TRIGGER IF EXISTS guest_tab_version`;
          yield* sql`DROP TRIGGER IF EXISTS guest_artifact_version`;
          yield* sql`DROP TABLE IF EXISTS guest_operations`;
          yield* sql`DELETE FROM lifecycle WHERE name = 'guest_clock'`;
          const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
          if (user_version < 17) yield* sql`PRAGMA user_version = 17`;
        }),
      ),
    );
  }

  async convertLegacyPlans(): Promise<void> {
    const sql = this.sql;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE artifacts SET document = json_set(document, '$.kind', 'html') WHERE json_extract(document, '$.kind') = 'plan' AND json_extract(document, '$.mediaType') = 'text/html'`;
          yield* sql`UPDATE live_tabs SET document = json_set(document, '$.type', 'file') WHERE json_extract(document, '$.type') = 'plan' AND artifact_id IN (SELECT id FROM artifacts WHERE json_extract(document, '$.kind') = 'html')`;
          const [{ user_version }] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
          if (user_version < 16) yield* sql`PRAGMA user_version = 16`;
        }),
      ),
    );
  }

  // Historical schema 13 migration: normalize legacy pull-requests rows to
  // permanent pull-requests tabs. Databases at schema 13+ skip this.
  private async initializeBuiltinPullRequests(): Promise<void> {
    const sql = this.sql;
    const [{ user_version }] = await this.run(sql<{ user_version: number }>`PRAGMA user_version`);
    if (user_version >= 13) return;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            id: string;
            artifact_id: string;
            document: string | null;
          }>`SELECT live_tabs.id, live_tabs.artifact_id, live_tabs.document FROM live_tabs JOIN artifacts ON artifacts.id = live_tabs.artifact_id WHERE json_extract(artifacts.document, '$.kind') = 'pull-requests' ORDER BY live_tabs.position`;
          for (const row of rows) {
            const document = row.document && {
              ...decode(Tab, JSON.parse(row.document)),
              type: "pull-requests",
              state: { version: 1, data: { artifactId: row.artifact_id } },
            };
            yield* sql`UPDATE live_tabs SET permanent = 1, document = ${document ? JSON.stringify(document) : null} WHERE id = ${row.id}`;
          }
          yield* sql`PRAGMA user_version = 13`;
        }),
      ),
    );
  }

  private async initializeRetention(): Promise<void> {
    const sql = this.sql;
    const [{ user_version }] = await this.run(sql<{ user_version: number }>`PRAGMA user_version`);
    if (user_version >= 5) return;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`ALTER TABLE live_tabs ADD COLUMN permanent INTEGER NOT NULL DEFAULT 0 CHECK (permanent IN (0, 1))`;
          yield* sql`ALTER TABLE live_tabs ADD COLUMN last_visible_at INTEGER NOT NULL DEFAULT 0`;
          yield* sql`ALTER TABLE live_tabs ADD COLUMN trashed_at INTEGER`;
          yield* sql`UPDATE live_tabs SET last_visible_at = ${Date.now()}`;
          yield* sql`PRAGMA user_version = 5`;
        }),
      ),
    );
  }

  async retainedTabs(): Promise<RetainedTab[]> {
    return (await this.tabs()).flatMap((row) => {
      if (!row.opened || !row.document) return [];
      const tab = decode(Tab, JSON.parse(row.document));
      return [
        {
          tab,
          permanent: isAlwaysPermanentTab(tab) || Boolean(row.permanent),
          lastVisibleAt: row.last_visible_at,
          trashedAt: row.trashed_at,
        },
      ];
    });
  }

  async retentionSnapshot(): Promise<RetentionSnapshot> {
    const sql = this.sql;
    return this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<LiveTab>`SELECT * FROM live_tabs ORDER BY position, rowid`;
          const tabs: RetainedTab[] = [];
          const trashedIds: string[] = [];
          const canvasTabIds: string[] = [];
          const appTabIds: string[] = [];
          let canvases = 0;
          let apps = 0;
          for (const row of rows) {
            if (!row.opened || !row.document) continue;
            const tab = decode(Tab, JSON.parse(row.document));
            tabs.push({
              tab,
              permanent: isAlwaysPermanentTab(tab) || Boolean(row.permanent),
              lastVisibleAt: row.last_visible_at,
              trashedAt: row.trashed_at,
            });
            if (row.trashed_at === null || !canTrashTab(tab)) continue;
            trashedIds.push(tab.id);
            if (tab.type === "canvas") {
              canvases++;
              canvasTabIds.push(tab.id);
            } else if (tab.type === "app") {
              apps++;
              appTabIds.push(tab.id);
            }
          }
          if (!trashedIds.length) return { tabs, trashSummary: EMPTY_TRASH_SUMMARY };
          const [localCounts] = yield* sql<{ notes: number; snoozes: number }>`
            SELECT
              coalesce(sum(CASE WHEN length(trim(coalesce(json_extract(local, '$.note'), ''))) > 0 THEN 1 ELSE 0 END), 0) AS notes,
              coalesce(sum(CASE WHEN json_extract(local, '$.snooze') IS NOT NULL THEN 1 ELSE 0 END), 0) AS snoozes
            FROM (
              SELECT local FROM pull_requests_current WHERE ${sql.in("tab_id", trashedIds)}
              UNION ALL
              SELECT local FROM github_workspace_issues WHERE ${sql.in("tab_id", trashedIds)}
              UNION ALL
              SELECT local FROM github_workspace_prs WHERE ${sql.in("tab_id", trashedIds)}
            )`;
          const [cardCounts] = canvasTabIds.length
            ? yield* sql<{ cards: number }>`
                SELECT count(*) AS cards FROM canvas_cards WHERE ${sql.in("tab_id", canvasTabIds)} AND deleted_at IS NULL`
            : [{ cards: 0 }];
          const [vfsCounts] = appTabIds.length
            ? yield* sql<{ vfsFiles: number }>`
                SELECT count(*) AS vfsFiles FROM app_vfs_entries WHERE ${sql.in("tab_id", appTabIds)} AND volume_id = ${LIVE_VOLUME_ID} AND folder = 0 AND deleted IS NULL`
            : [{ vfsFiles: 0 }];
          return {
            tabs,
            trashSummary: {
              tabs: trashedIds.length,
              notes: Number(localCounts.notes),
              snoozes: Number(localCounts.snoozes),
              canvases,
              cards: Number(cardCounts.cards),
              apps,
              vfsFiles: Number(vfsCounts.vfsFiles),
            },
          };
        }),
      ),
    );
  }

  async markTabsVisible(ids: readonly string[], now = Date.now()): Promise<void> {
    if (!ids.length) return;
    await this.run(
      this.sql`UPDATE live_tabs SET last_visible_at = max(last_visible_at, ${now}) WHERE ${this.sql.in("id", ids)} AND trashed_at IS NULL`,
    );
  }

  async setTabPermanent(id: string, permanent: boolean, now = Date.now()): Promise<void> {
    const sql = this.sql;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{
            document: string | null;
          }>`SELECT document FROM live_tabs WHERE id = ${id} AND trashed_at IS NULL`;
          if (!row) return yield* Effect.fail(new Error("This tab is no longer active."));
          if (
            !permanent &&
            row.document &&
            isAlwaysPermanentTab(decode(Tab, JSON.parse(row.document)))
          )
            return yield* Effect.fail(new Error("This tab is always permanent."));
          yield* sql`UPDATE live_tabs SET permanent = ${Number(permanent)}, last_visible_at = ${now} WHERE id = ${id} AND trashed_at IS NULL`;
        }),
      ),
    );
    for (const listener of this.listeners) listener();
  }

  /**
   * Closes an open tab to the drawer or reopens it, changing only the saved tab's
   * visibility so newer changes from desktop main stay. A closed tab moves to the end.
   * Returns whether the visibility changed.
   */
  async setTabHidden(id: string, hidden: boolean): Promise<boolean> {
    const sql = this.sql;
    const result = await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{
            document: string | null;
          }>`SELECT document FROM live_tabs WHERE id = ${id} AND opened = 1 AND trashed_at IS NULL`;
          if (!row?.document) return false;
          const saved = decode(Tab, JSON.parse(row.document));
          if (Boolean(saved.hidden) === hidden) return false;
          const document = JSON.stringify({ ...saved, hidden });
          if (hidden)
            yield* sql`UPDATE live_tabs SET document = ${document}, position = (SELECT coalesce(max(position), -1) + 1 FROM live_tabs) WHERE id = ${id}`;
          else yield* sql`UPDATE live_tabs SET document = ${document} WHERE id = ${id}`;
          return true;
        }),
      ),
    );
    for (const listener of this.listeners) listener();
    return result;
  }

  async trashTab(id: string, now = Date.now()): Promise<string[]> {
    const sql = this.sql;
    const rows = await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{
            document: string | null;
          }>`SELECT document FROM live_tabs WHERE id = ${id} AND opened = 1 AND trashed_at IS NULL`;
          if (row?.document && !canTrashTab(decode(Tab, JSON.parse(row.document))))
            return yield* Effect.fail(
              new Error("Built-in tabs can be closed, but cannot move to Trashcan."),
            );
          const trashed = yield* sql<{
            id: string;
          }>`UPDATE live_tabs SET trashed_at = ${now} WHERE id = ${id} AND opened = 1 AND trashed_at IS NULL RETURNING id`;
          if (trashed.length)
            yield* clearGitHubWorkspaceSyncing(
              sql,
              trashed.map((entry) => entry.id),
              new Date(now).toISOString(),
            );
          return trashed;
        }),
      ),
    );
    if (rows.length) for (const listener of this.listeners) listener();
    return rows.map((row) => row.id);
  }

  async restoreTab(id: string, now = Date.now()): Promise<Tab> {
    const sql = this.sql;
    const restored = await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{
            document: string | null;
          }>`SELECT document FROM live_tabs WHERE id = ${id} AND trashed_at IS NOT NULL AND document IS NOT NULL`;
          if (!row?.document)
            return yield* Effect.fail(new Error("This tab is no longer in Trashcan."));
          const tab = decode(Tab, JSON.parse(row.document));
          const visible = tab.hidden ? { ...tab, hidden: false } : tab;
          yield* sql`UPDATE live_tabs SET trashed_at = NULL, document = ${JSON.stringify(visible)}, last_visible_at = ${now}, position = (SELECT coalesce(max(position), -1) + 1 FROM live_tabs) WHERE id = ${id} AND trashed_at IS NOT NULL`;
          yield* clearGitHubWorkspaceSyncing(sql, [id], new Date(now).toISOString());
          return visible;
        }),
      ),
    );
    for (const listener of this.listeners) listener();
    return restored;
  }

  async expireTemporaryTabs(now = Date.now()): Promise<string[]> {
    const sql = this.sql;
    const result = await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const candidates = yield* sql<{
            id: string;
            document: string | null;
          }>`SELECT id, document FROM live_tabs WHERE opened = 1 AND permanent = 0 AND trashed_at IS NULL AND last_visible_at <= ${now - TEMPORARY_RETENTION_MS}`;
          const ids = candidates
            .filter(
              (row) =>
                !row.document || !isAlwaysPermanentTab(decode(Tab, JSON.parse(row.document))),
            )
            .map((row) => row.id);
          if (!ids.length) return [];
          const rows = yield* sql<{
            id: string;
          }>`UPDATE live_tabs SET trashed_at = ${now} WHERE ${sql.in("id", ids)} RETURNING id`;
          if (rows.length)
            yield* clearGitHubWorkspaceSyncing(
              sql,
              rows.map((row) => row.id),
              new Date(now).toISOString(),
            );
          return rows.map((row) => row.id);
        }),
      ),
    );
    for (const listener of this.listeners) listener();
    return result;
  }

  async expiredTrash(now = Date.now()): Promise<readonly TrashEntry[]> {
    return this.run(
      this.sql<TrashEntry>`SELECT id, trashed_at AS trashedAt FROM live_tabs WHERE trashed_at <= ${now - TRASH_RETENTION_MS}`,
    );
  }

  async emptyTrash(entries: readonly TrashEntry[]): Promise<string[]> {
    const sql = this.sql;
    const removed = await this.mutate(
      sql.withTransaction(
        Effect.gen(function* () {
          const removed: { id: string; artifact_id: string | null }[] = [];
          for (const entry of entries) {
            const [saved] = yield* sql<{
              document: string | null;
            }>`SELECT document FROM live_tabs WHERE id = ${entry.id}`;
            if (saved?.document && !canTrashTab(decode(Tab, JSON.parse(saved.document)))) continue;
            const rows = yield* sql<{
              id: string;
              artifact_id: string | null;
            }>`DELETE FROM live_tabs WHERE id = ${entry.id} AND trashed_at = ${entry.trashedAt} RETURNING id, artifact_id`;
            removed.push(...rows);
          }
          if (removed.length)
            yield* sql`UPDATE lifecycle SET value = (SELECT value + 1 FROM lifecycle WHERE name = 'max_revision') WHERE name = 'revision_floor'`;
          return removed;
        }),
      ),
      (rows) =>
        rows.flatMap((row): LiveEvent[] =>
          row.artifact_id ? [{ type: "deleted", id: row.artifact_id }] : [],
        ),
    );
    return removed.map((row) => row.id);
  }

  async tabs(): Promise<readonly LiveTab[]> {
    return this.run(this.sql<LiveTab>`SELECT * FROM live_tabs ORDER BY position, rowid`);
  }

  async importTabs(tabs: readonly Tab[], closed: readonly string[]): Promise<void> {
    const sql = this.sql;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const imported = yield* sql`SELECT 1 FROM lifecycle WHERE name = 'workspace_imported'`;
          if (imported.length) return;
          const openArtifacts = new Set(
            tabs.flatMap((tab) => (tabArtifactId(tab) ? [tabArtifactId(tab)!] : [])),
          );
          for (const id of closed)
            if (!openArtifacts.has(id)) yield* sql`DELETE FROM live_tabs WHERE artifact_id = ${id}`;
          for (const [position, tab] of tabs.entries()) {
            const artifactId = tabArtifactId(tab);
            const [artifact] = artifactId
              ? yield* sql<{
                  tab_id: string;
                }>`SELECT tab_id FROM artifacts WHERE id = ${artifactId}`
              : [];
            if (artifactId && !artifact) continue;
            yield* sql`INSERT INTO live_tabs(id, artifact_id, opened, document, position, created_at, last_visible_at)
          VALUES (${tab.id}, ${artifactId ?? null}, 1, ${JSON.stringify(tab)}, ${position}, ${Date.now()}, ${Date.now()}) ON CONFLICT(id) DO NOTHING`;
            if (artifact && artifact.tab_id !== tab.id) {
              yield* sql`INSERT INTO tab_blobs SELECT ${tab.id}, blob_id, staged_until FROM tab_blobs WHERE tab_id = ${artifact.tab_id}`;
              yield* sql`UPDATE artifacts SET tab_id = ${tab.id} WHERE id = ${artifactId!}`;
              yield* sql`DELETE FROM live_tabs WHERE id = ${artifact.tab_id} AND opened = 0`;
            }
          }
          if (closed.length)
            yield* sql`UPDATE lifecycle SET value = (SELECT value + 1 FROM lifecycle WHERE name = 'max_revision') WHERE name = 'revision_floor'`;
          yield* sql`INSERT INTO lifecycle VALUES ('workspace_imported', 1)`;
        }),
      ),
    );
  }

  async reserve(id: string, expectedRevision: number): Promise<string> {
    decode(Revision, expectedRevision);
    const sql = this.sql;
    return this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const [artifact] = yield* sql<{
            revision: number;
            tab_id: string;
          }>`SELECT revision, tab_id FROM artifacts WHERE id = ${id}`;
          if ((artifact?.revision ?? 0) !== expectedRevision)
            return yield* Effect.fail(
              new ScopeError(409, "Artifact changed. Read the current revision before updating."),
            );
          const [existing] = yield* sql<{
            id: string;
            trashed_at: number | null;
          }>`SELECT id, trashed_at FROM live_tabs WHERE artifact_id = ${id} LIMIT 1`;
          if (existing) {
            if (existing.trashed_at !== null)
              return yield* Effect.fail(
                new ScopeError(
                  409,
                  "This tab is in Trashcan. Restore it in Scope before updating.",
                ),
              );
            yield* sql`UPDATE live_tabs SET created_at = ${Date.now()} WHERE id = ${existing.id}`;
            return artifact?.tab_id ?? existing.id;
          }
          const tabId = randomUUID();
          yield* sql`INSERT INTO live_tabs(id, artifact_id, opened, created_at) VALUES (${tabId}, ${id}, 0, ${Date.now()})`;
          return tabId;
        }),
      ),
    );
  }

  async openTab(value: Tab, artifactRevision?: number): Promise<Tab | null> {
    const tab = decode(Tab, value);
    if (artifactRevision !== undefined) decode(Revision, artifactRevision);
    const artifactId = tabArtifactId(tab);
    const sql = this.sql;
    const result = await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          let id = tab.id;
          const [requested] = yield* sql<{
            document: string | null;
          }>`SELECT document FROM live_tabs WHERE id = ${id}`;
          const kind = yield* artifactKind(sql, artifactId);
          if (kind && tabCategory({ type: kind }) !== "document" && tab.type !== kind)
            return yield* Effect.fail(
              new Error("Built-in and app artifacts open only in their own tab type."),
            );
          if (requested?.document)
            assertTabTypeAllowed(decode(Tab, JSON.parse(requested.document)), tab, kind);
          if (isBuiltinTab(tab) && !artifactId) {
            const candidates = yield* sql<{
              document: string;
            }>`SELECT document FROM live_tabs WHERE opened = 1 AND document IS NOT NULL AND artifact_id IS NULL`;
            const existing = candidates
              .map((row) => decode(Tab, JSON.parse(row.document)))
              .find((entry) => entry.type === tab.type);
            if (existing) {
              const reopened = { ...existing, hidden: false };
              yield* sql`UPDATE live_tabs SET document = ${JSON.stringify(reopened)}, permanent = 1, trashed_at = NULL WHERE id = ${existing.id}`;
              return reopened;
            }
          }
          if (artifactId) {
            const [row] = yield* sql<{
              tab_id: string;
              revision: number;
            }>`SELECT tab_id, revision FROM artifacts WHERE id = ${artifactId}`;
            // A delayed open must not adopt a replacement with the same artifact ID.
            if (
              !row ||
              (artifactRevision === undefined
                ? row.tab_id !== tab.id
                : row.revision !== artifactRevision)
            )
              return null;
            id = row.tab_id;
          } else {
            yield* sql`INSERT INTO live_tabs(id, artifact_id, opened, created_at) VALUES (${id}, NULL, 0, ${Date.now()}) ON CONFLICT(id) DO NOTHING`;
          }
          const [saved] = yield* sql<{
            document: string | null;
          }>`SELECT document FROM live_tabs WHERE id = ${id}`;
          const previous = saved?.document ? decode(Tab, JSON.parse(saved.document)) : undefined;
          if (previous) assertTabTypeAllowed(previous, tab, kind);
          const opened = previous && staleFolderTab(previous, tab) ? previous : { ...tab, id };
          const rows =
            yield* sql`UPDATE live_tabs SET opened = 1, document = ${JSON.stringify(opened)},
          permanent = CASE WHEN ${Number(isAlwaysPermanentTab(opened))} OR (opened = 0 AND ${Number(createsPermanentTab(opened))}) THEN 1 ELSE permanent END,
          last_visible_at = CASE WHEN opened = 0 THEN ${Date.now()} ELSE last_visible_at END,
          position = CASE WHEN opened = 0 THEN (SELECT coalesce(max(position), -1) + 1 FROM live_tabs WHERE opened = 1) ELSE position END
          WHERE id = ${id} AND trashed_at IS NULL AND artifact_id IS ${artifactId ?? null} RETURNING id`;
          return rows.length ? opened : null;
        }),
      ),
    );
    for (const listener of this.listeners) listener();
    return result;
  }

  async saveTabs(tabs: readonly Tab[]): Promise<void> {
    const sql = this.sql;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          for (const [position, tab] of tabs.entries()) {
            const [saved] = yield* sql<{
              document: string | null;
            }>`SELECT document FROM live_tabs WHERE id = ${tab.id}`;
            const previous = saved?.document ? decode(Tab, JSON.parse(saved.document)) : undefined;
            if (previous)
              assertTabTypeAllowed(previous, tab, yield* artifactKind(sql, tabArtifactId(tab)));
            // Desktop main changed this Folder tab after the renderer read it.
            if (previous && staleFolderTab(previous, tab)) continue;
            yield* sql`UPDATE live_tabs SET document = ${JSON.stringify(tab)}, position = ${position} WHERE id = ${tab.id} AND opened = 1 AND trashed_at IS NULL AND artifact_id IS ${tabArtifactId(tab) ?? null}`;
          }
        }),
      ),
    );
    for (const listener of this.listeners) listener();
  }

  async openFolderTab(
    input: FolderIdentity & { title?: string; select?: FolderSelection; groupId: string },
    now = Date.now(),
  ) {
    const opened = await this.run(openFolderTab(this.sql, { ...input, now }));
    for (const listener of this.listeners) listener();
    return opened;
  }

  async createAppTab(input: { groupId: string; title?: string }): Promise<Tab> {
    const tab = await this.run(createAppTab(this.sql, input));
    for (const listener of this.listeners) listener();
    return tab;
  }

  async promotePrototypeToApp(input: { sourceTabId: string; sourceCardId: string }): Promise<Tab> {
    const tab = await this.run(promotePrototypeToApp(this.sql, input));
    for (const listener of this.listeners) listener();
    return tab;
  }

  /** The one tab for a folder, and whether it is in the tab strip. */
  findFolderTab(identity: FolderIdentity): Promise<{ tabId: string; open: boolean } | undefined> {
    return this.run(findFolderTab(this.sql, identity));
  }

  /** The folder a Folder tab shows. The tab record's own copy is display state only. */
  async folderIdentity(tabId: string): Promise<FolderIdentity | undefined> {
    const [row] = await this.run(
      this.sql<{
        machine_id: string;
        path: string;
      }>`SELECT machine_id, path FROM folder_tabs WHERE tab_id = ${tabId}`,
    );
    return row ? decode(FolderIdentity, { machineId: row.machine_id, path: row.path }) : undefined;
  }

  async removeArtifact(id: string): Promise<boolean> {
    const sql = this.sql;
    const checkpoint = this.checkpoint;
    return this.mutate(
      sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql`SELECT id FROM live_tabs WHERE artifact_id = ${id}`;
          yield* sql`DELETE FROM live_tabs WHERE artifact_id = ${id}`;
          yield* Effect.promise(() => checkpoint("inside-close-transaction"));
          if (rows.length)
            yield* sql`UPDATE lifecycle SET value = (SELECT value + 1 FROM lifecycle WHERE name = 'max_revision') WHERE name = 'revision_floor'`;
          return rows.length > 0;
        }),
      ),
      () => ({ type: "deleted", id }),
    );
  }

  async promptDraft(id: string): Promise<PromptDraft | null> {
    decode(Uuid, id);
    const [row] = await this.run(this.sql<{ document: string }>`SELECT d.document FROM tab_drafts d
      JOIN live_tabs t ON t.id = d.tab_id WHERE d.tab_id = ${id}
      AND json_extract(t.document, '$.type') = 'prompts'`);
    return row ? decode(PromptDraft, JSON.parse(row.document)) : null;
  }

  async savePromptDraft(id: string, value: PromptDraft | null): Promise<void> {
    decode(Uuid, id);
    const draft = value === null ? null : decode(PromptDraft, value);
    if (draft === null) {
      await this.run(this.sql`DELETE FROM tab_drafts WHERE tab_id = ${id} AND tab_id IN
        (SELECT id FROM live_tabs WHERE json_extract(document, '$.type') = 'prompts')`);
      return;
    }
    const rows = await this.run(this.sql`INSERT INTO tab_drafts(tab_id, document)
      SELECT id, ${JSON.stringify(draft)} FROM live_tabs WHERE id = ${id}
      AND json_extract(document, '$.type') = 'prompts'
      ON CONFLICT(tab_id) DO UPDATE SET document = excluded.document RETURNING tab_id`);
    if (!rows.length) throw new Error("This Prompts tab no longer exists.");
  }

  async sketchpadDraft(id: string): Promise<SketchpadDraft | null> {
    decode(Uuid, id);
    const [row] = await this.run(
      this.sql<{
        document: string;
      }>`SELECT d.document FROM tab_drafts d JOIN live_tabs t ON t.id = d.tab_id
        WHERE d.tab_id = ${id} AND json_extract(t.document, '$.type') = 'sketchpad'`,
    );
    return row ? decode(SketchpadDraft, JSON.parse(row.document)) : null;
  }

  async saveSketchpadDraft(id: string, value: unknown): Promise<void> {
    decode(Uuid, id);
    const draft = decode(SketchpadDraft, value);
    const rows = await this.run(this.sql`INSERT INTO tab_drafts(tab_id, document)
      SELECT id, ${JSON.stringify(draft)} FROM live_tabs
      WHERE id = ${id} AND json_extract(document, '$.type') = 'sketchpad'
      ON CONFLICT(tab_id) DO UPDATE SET document = excluded.document RETURNING tab_id`);
    if (!rows.length) throw new Error("The Sketchpad tab is unavailable.");
  }

  async deleteSketchpadDraft(id: string): Promise<void> {
    decode(Uuid, id);
    await this.run(this.sql`DELETE FROM tab_drafts WHERE tab_id = ${id}
      AND tab_id IN (SELECT id FROM live_tabs WHERE json_extract(document, '$.type') = 'sketchpad')`);
  }

  // Scope no longer has diagram tabs. Remove saved ones with their artifacts and drafts.
  async removeDiagramTabs(): Promise<string[]> {
    const sql = this.sql;
    return this.mutate(
      sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ id: string; artifact_id: string | null }>`SELECT id, artifact_id
            FROM live_tabs WHERE json_extract(document, '$.type') = 'diagram'`;
          if (!rows.length) return [];
          for (const row of rows)
            yield* row.artifact_id
              ? sql`DELETE FROM live_tabs WHERE artifact_id = ${row.artifact_id}`
              : sql`DELETE FROM live_tabs WHERE id = ${row.id}`;
          yield* sql`UPDATE lifecycle SET value = (SELECT value + 1 FROM lifecycle WHERE name = 'max_revision') WHERE name = 'revision_floor'`;
          return rows.flatMap((row) => (row.artifact_id ? [row.artifact_id] : []));
        }),
      ),
      (ids) => ids.map((id) => ({ type: "deleted" as const, id })),
    );
  }

  async reclaim(now = Date.now()): Promise<number> {
    const sql = this.sql;
    return this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM tab_blobs WHERE staged_until <= ${now} AND NOT EXISTS (SELECT 1 FROM artifacts WHERE artifacts.tab_id = tab_blobs.tab_id AND artifacts.blob_id = tab_blobs.blob_id) AND NOT EXISTS (SELECT 1 FROM publications WHERE publications.tab_id = tab_blobs.tab_id AND (publications.checkpoint_blob = tab_blobs.blob_id OR publications.operation_blob = tab_blobs.blob_id))`;
          yield* sql`DELETE FROM live_tabs WHERE opened = 0 AND created_at <= ${now - UPLOAD_GRACE_MS} AND NOT EXISTS (SELECT 1 FROM artifacts WHERE artifacts.tab_id = live_tabs.id) AND NOT EXISTS (SELECT 1 FROM tab_blobs WHERE tab_blobs.tab_id = live_tabs.id)`;
          const [row] = yield* sql<{
            bytes: number;
          }>`SELECT coalesce(sum(length(content)), 0) AS bytes FROM blobs WHERE id NOT IN (SELECT blob_id FROM artifacts UNION SELECT checkpoint_blob FROM publications WHERE checkpoint_blob IS NOT NULL UNION SELECT operation_blob FROM publications WHERE operation_blob IS NOT NULL)`;
          return row.bytes;
        }),
      ),
    );
  }

  async upload(tabId: string, chunks: AsyncIterable<Uint8Array>): Promise<string> {
    decode(Uuid, tabId);
    const rows = await this.run(
      this.sql`UPDATE live_tabs SET created_at = ${Date.now()} WHERE id = ${tabId} AND trashed_at IS NULL RETURNING id`,
    );
    if (!rows.length) throw new ScopeError(404, "Create the tab before uploading content.");
    const parts: Buffer[] = [];
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of chunks) {
      size += chunk.byteLength;
      if (size > MAX_CONTENT_BYTES) throw new ScopeError(413, "Artifact exceeds the 32 MiB limit.");
      hash.update(chunk);
      parts.push(Buffer.from(chunk));
    }
    const id = hash.digest("hex");
    const bytes = Buffer.concat(parts, size);
    const sql = this.sql;
    await this.run(
      sql.withTransaction(
        Effect.gen(function* () {
          const alive =
            yield* sql`SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
          if (!alive.length) return yield* Effect.fail(new ScopeError(404, "This tab is closed."));
          yield* sql`INSERT INTO blobs(id, content) VALUES (${id}, ${bytes}) ON CONFLICT(id) DO NOTHING`;
          yield* sql`INSERT INTO tab_blobs VALUES (${tabId}, ${id}, ${Date.now() + UPLOAD_GRACE_MS}) ON CONFLICT(tab_id, blob_id) DO UPDATE SET staged_until = excluded.staged_until`;
        }),
      ),
    );
    return id;
  }

  async content(id: string): Promise<Buffer> {
    decode(BlobId, id);
    const [row] = await this.run(
      this.sql<{ content: Uint8Array }>`SELECT content FROM blobs WHERE id = ${id}`,
    );
    if (!row) throw new ScopeError(404, "Artifact content not found.");
    return Buffer.from(row.content);
  }

  async get(id: string): Promise<Artifact> {
    const [row] = await this.run(
      this.sql<{ document: string }>`SELECT document FROM artifacts WHERE id = ${id}`,
    );
    if (!row) throw new ScopeError(404, "Artifact not found.");
    return decode(Artifact, JSON.parse(row.document));
  }

  async named(name: string): Promise<Artifact> {
    const [row] = await this.run(
      this.sql<{
        document: string;
      }>`SELECT document FROM artifacts WHERE json_extract(document, '$.name') = ${name}`,
    );
    if (!row) throw new ScopeError(404, "Named tab not found.");
    return decode(Artifact, JSON.parse(row.document));
  }

  async list(after = ""): Promise<{ items: Artifact[]; next: string | null }> {
    const rows = await this.run(
      this.sql<{
        document: string;
      }>`SELECT document FROM artifacts WHERE id > ${after} ORDER BY id LIMIT 101`,
    );
    const items = rows.slice(0, 100).map((row) => decode(Artifact, JSON.parse(row.document)));
    return { items, next: rows.length > 100 ? items.at(-1)!.id : null };
  }

  async put(id: string, input: ArtifactWrite): Promise<Artifact> {
    validateArtifactContent(input);
    const sql = this.sql;
    return this.mutate(
      sql.withTransaction(
        Effect.gen(function* () {
          const [tab] =
            yield* sql`SELECT id FROM live_tabs WHERE id = ${input.tabId} AND artifact_id = ${id} AND trashed_at IS NULL`;
          if (!tab)
            return yield* Effect.fail(
              new ScopeError(409, "This tab was closed. Create a new publication explicitly."),
            );
          const [blob] = yield* sql<{
            size: number;
          }>`SELECT length(content) AS size FROM blobs JOIN tab_blobs ON tab_blobs.blob_id = blobs.id WHERE blobs.id = ${input.blob} AND tab_blobs.tab_id = ${input.tabId}`;
          if (!blob)
            return yield* Effect.fail(new ScopeError(400, "Upload the content to this tab first."));
          const stored = { blob: input.blob, size: blob.size };
          const [current] = yield* sql<{
            document: string;
          }>`SELECT document FROM artifacts WHERE id = ${id}`;
          const previous = current ? decode(Artifact, JSON.parse(current.document)) : undefined;
          if ((previous?.revision ?? 0) !== input.expectedRevision)
            return yield* Effect.fail(
              new ScopeError(409, "Artifact changed. Read the current revision before updating."),
            );
          if (previous?.kind === "retro") {
            if (input.kind !== "retro")
              return yield* Effect.fail(
                new ScopeError(409, "A retrospective's kind cannot change."),
              );
            const [report] = yield* sql<{
              document: string;
            }>`SELECT document FROM retro_reports WHERE tab_id = ${input.tabId}`;
            if (report && JSON.parse(report.document).status === "finished")
              return yield* Effect.fail(
                new ScopeError(409, "Finished retrospectives are read-only."),
              );
          }
          if (input.kind === "retro" && !(previous?.name ?? input.name))
            return yield* Effect.fail(new ScopeError(400, "Retrospectives require a tab name."));
          if (previous?.kind === "pull-requests" && input.kind !== "pull-requests")
            return yield* Effect.fail(
              new ScopeError(409, "A pull request tab's kind cannot change."),
            );
          if (input.kind === "pull-requests" && !(previous?.name ?? input.name))
            return yield* Effect.fail(new ScopeError(400, "Pull request tabs require a name."));
          if (previous?.kind === "github-workspace" && input.kind !== "github-workspace")
            return yield* Effect.fail(
              new ScopeError(409, "A GitHub workspace tab's kind cannot change."),
            );
          if (input.kind === "github-workspace" && !(previous?.name ?? input.name))
            return yield* Effect.fail(new ScopeError(400, "GitHub workspace tabs require a name."));
          if (
            previous?.kind === "plan" &&
            (input.kind !== "plan" || input.mediaType !== "application/json")
          )
            return yield* Effect.fail(
              new ScopeError(
                409,
                "Structured plans require JSON publication with an explicit revision; HTML cannot replace them.",
              ),
            );
          if (input.kind === "plan" && !(previous?.name ?? input.name))
            return yield* Effect.fail(new ScopeError(400, "Plans require a tab name."));
          if (input.kind === "plan" && input.mediaType === "application/json") {
            if (previous && previous.kind !== "plan")
              return yield* Effect.fail(
                new ScopeError(409, "Create a structured plan under a new name."),
              );
            const [planBlob] = yield* sql<{
              content: Uint8Array;
            }>`SELECT content FROM blobs WHERE id = ${input.blob}`;
            const [oldBlob] = previous
              ? yield* sql<{
                  content: Uint8Array;
                }>`SELECT content FROM blobs WHERE id = ${previous.blob}`
              : [];
            const settled = yield* Effect.try({
              try: () => {
                const plan = readPlan(planBlob.content);
                if (plan.title !== input.title)
                  throw new ScopeError(400, "Plan and artifact titles must match.");
                const settled = settlePlan(
                  plan,
                  previous?.kind === "plan" && oldBlob ? readPlan(oldBlob.content) : undefined,
                );
                return JSON.stringify(settled) === JSON.stringify(plan)
                  ? undefined
                  : Buffer.from(JSON.stringify(settled));
              },
              catch: (error) => error as ScopeError,
            });
            // Hub-queued publishes cannot see the stored plan, so progress is settled here.
            if (settled) {
              stored.blob = createHash("sha256").update(settled).digest("hex");
              stored.size = settled.byteLength;
              yield* sql`INSERT INTO blobs(id, content) VALUES (${stored.blob}, ${settled}) ON CONFLICT(id) DO NOTHING`;
              yield* sql`INSERT INTO tab_blobs VALUES (${input.tabId}, ${stored.blob}, 0) ON CONFLICT(tab_id, blob_id) DO NOTHING`;
            }
          }
          const { expectedRevision, tabId, ...metadata } = { ...input, blob: stored.blob };
          if (metadata.kind === "plan" && metadata.mediaType === "text/html")
            metadata.kind = "html";
          if (previous?.name && input.name && previous.name !== input.name)
            return yield* Effect.fail(new ScopeError(409, "A tab's name cannot change."));
          const name = previous?.name ?? input.name;
          if (name) {
            const duplicate =
              yield* sql`SELECT id FROM artifacts WHERE json_extract(document, '$.name') = ${name} AND id <> ${id}`;
            if (duplicate.length)
              return yield* Effect.fail(new ScopeError(409, "This tab name is already in use."));
          }
          const [counter] = yield* sql<{
            value: number;
          }>`SELECT value FROM lifecycle WHERE name = 'revision_floor'`;
          const revision = previous ? expectedRevision + 1 : counter.value;
          yield* sql`UPDATE lifecycle SET value = max(value, ${revision}) WHERE name = 'max_revision'`;
          const now = new Date().toISOString();
          const artifact = decode(Artifact, {
            ...metadata,
            ...(name ? { name } : {}),
            id,
            revision,
            size: stored.size,
            createdAt: previous?.createdAt ?? now,
            updatedAt: now,
          });
          yield* sql`INSERT INTO artifacts(id, revision, document, tab_id, blob_id) VALUES (${id}, ${revision}, ${JSON.stringify(artifact)}, ${tabId}, ${stored.blob})
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, document = excluded.document, blob_id = excluded.blob_id`;
          yield* initializeRetroTab(sql, tabId, artifact);
          yield* initializePullRequestsTab(sql, tabId, artifact);
          yield* initializeGitHubWorkspaceTab(sql, tabId, artifact);
          if (
            (input.kind === "plan" && !previous) ||
            (artifact.kind === "retro" && previous?.kind !== "retro") ||
            (artifact.kind === "pull-requests" && previous?.kind !== "pull-requests") ||
            (artifact.kind === "github-workspace" && previous?.kind !== "github-workspace")
          )
            yield* sql`UPDATE live_tabs SET permanent = 1 WHERE id = ${tabId}`;
          return artifact;
        }),
      ),
      (artifact) => ({ type: "artifact", artifact }),
    );
  }

  async replaceContent(
    id: string,
    expectedRevision: number,
    title: string,
    bytes: Uint8Array,
  ): Promise<Artifact> {
    if (bytes.byteLength > MAX_CONTENT_BYTES)
      throw new ScopeError(413, "Artifact exceeds the 32 MiB limit.");
    const blob = createHash("sha256").update(bytes).digest("hex");
    const sql = this.sql;
    return this.mutate(
      sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{
            document: string;
            tab_id: string;
          }>`SELECT artifacts.document, tab_id FROM artifacts JOIN live_tabs ON live_tabs.id = artifacts.tab_id WHERE artifacts.id = ${id} AND live_tabs.trashed_at IS NULL`;
          if (!row) return yield* Effect.fail(new ScopeError(404, "This tab is closed."));
          const previous = decode(Artifact, JSON.parse(row.document));
          if (previous.kind === "plan")
            return yield* Effect.fail(
              new ScopeError(409, "Use structured plan publication with an explicit revision."),
            );
          if (previous.kind === "retro") {
            const [report] = yield* sql<{
              document: string;
            }>`SELECT document FROM retro_reports WHERE tab_id = ${row.tab_id}`;
            if (report && JSON.parse(report.document).status === "finished")
              return yield* Effect.fail(
                new ScopeError(409, "Finished retrospectives are read-only."),
              );
          }
          if (previous.revision !== expectedRevision)
            return yield* Effect.fail(
              new ScopeError(409, "Artifact changed. Read the current revision before updating."),
            );
          const artifact = decode(Artifact, {
            ...previous,
            title,
            blob,
            size: bytes.byteLength,
            revision: expectedRevision + 1,
            updatedAt: new Date().toISOString(),
          });
          yield* sql`INSERT INTO blobs(id, content) VALUES (${blob}, ${bytes}) ON CONFLICT(id) DO NOTHING`;
          // Editor saves commit content and metadata together, so they need no upload grace period.
          // An existing staging reference still protects a concurrent external upload.
          yield* sql`INSERT INTO tab_blobs VALUES (${row.tab_id}, ${blob}, 0) ON CONFLICT(tab_id, blob_id) DO NOTHING`;
          yield* sql`UPDATE artifacts SET revision = ${artifact.revision}, document = ${JSON.stringify(artifact)}, blob_id = ${blob} WHERE id = ${id}`;
          yield* sql`UPDATE lifecycle SET value = max(value, ${artifact.revision}) WHERE name = 'max_revision'`;
          yield* sql`DELETE FROM tab_blobs WHERE tab_id = ${row.tab_id} AND staged_until = 0 AND blob_id <> ${blob} AND NOT EXISTS (SELECT 1 FROM publications WHERE publications.tab_id = tab_blobs.tab_id AND (publications.checkpoint_blob = tab_blobs.blob_id OR publications.operation_blob = tab_blobs.blob_id))`;
          return artifact;
        }),
      ),
      (artifact) => ({ type: "artifact", artifact }),
    );
  }

  async close(): Promise<void> {
    await this.maintenance?.close();
    await this.runtime.dispose();
  }
}
