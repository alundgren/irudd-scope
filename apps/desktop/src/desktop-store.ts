import { HarnessScanStore } from "./harness-scans.ts";
import { FolderOperations } from "@irudd-scope/folder";
import {
  RetroConfiguration,
  emptyRetroConfiguration,
  type RetroCommand,
} from "@irudd-scope/protocol/retro";
import { ScopeError } from "@irudd-scope/protocol";
import { createHash } from "node:crypto";
import { DatabaseMaintenance } from "@irudd-scope/sqlite";
import { chmod, mkdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Effect, ManagedRuntime, Schema } from "effect";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { decode } from "@irudd-scope/protocol";
import { ChatPanelState, ChatProgramChoice } from "./plugins/canvas/chat/contract.ts";
import { CanvasToolbarState } from "./plugins/canvas/contract.ts";
import { memoryCredentials, type CredentialStore, type CredentialFactory } from "./credentials.ts";

import { decodeSettingsUpdate, type SettingsUpdate, type SettingsView } from "./settings.ts";
import {
  AppModelRolesSchema,
  DEFAULT_APP_MODEL_ROLES,
  DEFAULT_GLOBAL_DAILY_CAP_USD,
  normalizeOpenRouterModelId,
  normalizeSpendCapUsd,
  SpendCapUsdSchema,
  type AppModelRoles,
} from "./capabilities/ai/config.ts";
import {
  Uuid,
  TabGroup,
  importWorkspace,
  importedClosedArtifacts,
  type Workspace,
} from "./workspace/contract.ts";
import { Remote, Remotes } from "./remote-contract.ts";
import { RemoteToken } from "@irudd-scope/protocol/remote";
import { machineRetroConfiguration } from "./retro-configuration.ts";
import type { MemoryConfiguration } from "@irudd-scope/protocol/memory";
import { LibrarianView, type LibrarianReply } from "@irudd-scope/protocol/librarian";
import {
  MemoryPreferences,
  emptyMemoryPreferences,
  withMemoryDestinations,
  withoutMemoryDestinations,
} from "./memory-contract.ts";

// Older Scope builds require these provider fields in the saved settings document.
const SAVED_PROVIDER = "openrouter";
const SAVED_MODEL = "google/gemini-3.8-flash";
const SavedSettings = Schema.Struct({
  version: Schema.Literal(2),
  voiceGenerationEnabled: Schema.optionalKey(Schema.Boolean),
  provider: Schema.Literal(SAVED_PROVIDER),
  model: Schema.Literal(SAVED_MODEL),
});
const CardChatPreference = Schema.Struct({ enabled: Schema.Boolean });
const AppModelsPreference = Schema.Struct({
  enabled: Schema.Boolean,
  models: AppModelRolesSchema,
  dailyCapUsd: SpendCapUsdSchema,
});
type AppModelsPreferenceType = {
  enabled: boolean;
  models: AppModelRoles;
  dailyCapUsd: number;
};
function defaultAppModelsPreference(): AppModelsPreferenceType {
  return {
    enabled: false,
    models: { ...DEFAULT_APP_MODEL_ROLES },
    dailyCapUsd: DEFAULT_GLOBAL_DAILY_CAP_USD,
  };
}
function readAppModelsPreference(document: string): AppModelsPreferenceType {
  try {
    const parsed = decode(AppModelsPreference, JSON.parse(document));
    return {
      enabled: parsed.enabled,
      models: {
        fast: normalizeOpenRouterModelId(parsed.models.fast, "Fast model"),
        smart: normalizeOpenRouterModelId(parsed.models.smart, "Smart model"),
      },
      dailyCapUsd: normalizeSpendCapUsd(parsed.dailyCapUsd, "Global daily spend cap"),
    };
  } catch {
    return defaultAppModelsPreference();
  }
}
function readProgramChoice(document: string): ChatProgramChoice | null {
  try {
    return decode(ChatProgramChoice, JSON.parse(document));
  } catch {
    return null;
  }
}
const LegacySettings = Schema.Struct({
  ...SavedSettings.fields,
  version: Schema.Literals([1, 2]),
  endpoint: Schema.optionalKey(Schema.String),
  hubToken: Schema.optionalKey(Schema.String),
  apiKey: Schema.optionalKey(Schema.String),
  // Removed diagram generation switch; read so older documents still load, then dropped.
  diagramGenerationEnabled: Schema.optionalKey(Schema.Boolean),
  // Removed content color scheme choice; read so older documents still load, then dropped.
  appearance: Schema.optionalKey(Schema.Literals(["system", "light", "dark"])),
});
const databaseRuntime = (filename: string) => ManagedRuntime.make(SqliteClient.layer({ filename }));

export class DesktopStore {
  maintenance!: DatabaseMaintenance;
  harnessScans!: HarnessScanStore;
  readonly folderOperations = new FolderOperations({
    read: async () => {
      await this.pending;
      const [row] = await this.run(
        this.sql!<{
          document: string;
        }>`SELECT document FROM preferences WHERE name = 'folder-operations-v1'`,
      );
      return row ? JSON.parse(row.document) : undefined;
    },
    write: (document) =>
      this.enqueue(async () => {
        await this.run(
          this.sql!`INSERT INTO preferences(name, document) VALUES ('folder-operations-v1', ${JSON.stringify(document)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
        );
      }),
  });
  private saved: typeof SavedSettings.Type = {
    version: 2,
    provider: SAVED_PROVIDER,
    model: SAVED_MODEL,
  };
  private runtime?: ReturnType<typeof databaseRuntime>;
  private sql?: SqliteClient.SqliteClient;
  private hasApiKey: boolean | null = null;
  // Kept in its own row because older builds reject unknown fields in the settings document.
  private cardChatEnabled = false;
  private cardChatProgram: ChatProgramChoice | null = null;
  private appModels: AppModelsPreferenceType = defaultAppModelsPreference();
  private readonly settingsListeners = new Set<(settings: SettingsView) => void>();
  private credentialError?: string;
  private legacyApiKey?: string;
  private pending = Promise.resolve();
  private readonly credentials: CredentialStore;
  readonly filename: string;

  constructor(
    private readonly directory: string,
    credentials: CredentialStore | CredentialFactory = memoryCredentials(),
    private readonly decodeLegacySecret?: (bytes: Buffer) => Promise<string>,
  ) {
    this.filename = join(directory, "desktop.db");
    this.credentials =
      typeof credentials === "function"
        ? credentials({
            read: async () => {
              const [row] = await this.run(
                this.sql!<{
                  document: string;
                }>`SELECT document FROM preferences WHERE name = 'windows-credentials'`,
              );
              return row ? JSON.parse(row.document) : undefined;
            },
            write: async (document) => {
              // Credential operations already run within the store's write queue.
              if (document === undefined) {
                await this.run(
                  this.sql!`DELETE FROM preferences WHERE name = 'windows-credentials'`,
                );
              } else {
                await this.run(
                  this.sql!`INSERT INTO preferences(name, document) VALUES ('windows-credentials', ${JSON.stringify(document)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
                );
              }
            },
          })
        : credentials;
  }

  async load(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const filename = join(this.directory, "desktop.db");
    this.runtime = databaseRuntime(filename);
    try {
      const sql = (this.sql = await this.runtime.runPromise(SqliteClient.SqliteClient));
      await chmod(filename, 0o600);
      await this.run(sql`PRAGMA busy_timeout = 50`);
      this.harnessScans = new HarnessScanStore({
        sql,
        run: (effect) => this.run(effect),
        enqueue: (action) => this.enqueue(action),
      });
      await this.harnessScans.initialize();

      const [{ user_version: version }] = await this.run(
        sql<{ user_version: number }>`PRAGMA user_version`,
      );
      if (version > 8) throw new Error("The desktop database requires a newer Scope version.");
      await this.run(
        sql`CREATE TABLE IF NOT EXISTS preferences (
          name TEXT PRIMARY KEY, document TEXT NOT NULL CHECK (json_valid(document))
        ) STRICT`,
      );
      const [row] = await this.run(
        sql<{ document: string }>`SELECT document FROM preferences WHERE name = 'settings'`,
      );
      const [chat] = await this.run(
        sql<{ document: string }>`SELECT document FROM preferences WHERE name = 'card-chat'`,
      );
      this.cardChatEnabled = chat
        ? decode(CardChatPreference, JSON.parse(chat.document)).enabled
        : false;
      const [program] = await this.run(
        sql<{
          document: string;
        }>`SELECT document FROM preferences WHERE name = 'card-chat-program'`,
      );
      // A choice this build can't read, such as one from a newer Scope, falls back to the default.
      this.cardChatProgram = program ? readProgramChoice(program.document) : null;
      const [appModelsRow] = await this.run(
        sql<{
          document: string;
        }>`SELECT document FROM preferences WHERE name = 'app-models'`,
      );
      this.appModels = appModelsRow
        ? readAppModelsPreference(appModelsRow.document)
        : defaultAppModelsPreference();
      const legacy = await readFile(join(this.directory, "settings.json"), "utf8").catch(
        (error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
          throw error;
        },
      );
      const old = legacy === null ? undefined : decode(LegacySettings, JSON.parse(legacy));
      this.legacyApiKey = old?.apiKey;
      const saved = row ? decode(LegacySettings, JSON.parse(row.document)) : old;
      if (saved) {
        this.saved = {
          version: 2,
          provider: saved.provider,
          model: saved.model,
          voiceGenerationEnabled: saved.voiceGenerationEnabled ?? false,
        };
      }
      const document = JSON.stringify(this.saved);
      await this.run(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO preferences(name, document) VALUES ('settings', ${document})
              ON CONFLICT(name) DO UPDATE SET document = excluded.document`;
            const [workspace] = yield* sql<{
              document: string;
            }>`SELECT document FROM preferences WHERE name = 'workspace'`;
            if (workspace) {
              const value = JSON.parse(workspace.document);
              if (!("version" in value)) {
                const imported = importWorkspace(value);
                const closed = importedClosedArtifacts(value).map((artifactId) => ({
                  id: crypto.randomUUID(),
                  groupId: imported.groups[0].id,
                  type: "file",
                  title: artifactId,
                  state: { version: 1, data: { artifactId } },
                }));
                yield* sql`UPDATE preferences SET document = ${JSON.stringify({ ...imported, version: 2, closed })} WHERE name = 'workspace'`;
              }
            }
            yield* sql`CREATE TABLE IF NOT EXISTS voice_requests (
              request_id TEXT PRIMARY KEY,
              payload_hash TEXT NOT NULL,
              expires_at INTEGER NOT NULL,
              receipt TEXT NOT NULL CHECK (json_valid(receipt)),
              audio BLOB
            ) STRICT`;
            yield* sql`CREATE TABLE IF NOT EXISTS retro_configuration_receipts(request_id TEXT PRIMARY KEY,payload TEXT NOT NULL,document TEXT NOT NULL CHECK(json_valid(document))) STRICT`;
            yield* sql`CREATE TABLE IF NOT EXISTS librarian_receipts(request_id TEXT PRIMARY KEY,payload TEXT NOT NULL,document TEXT NOT NULL CHECK(json_valid(document))) STRICT`;
            yield* sql`CREATE TABLE IF NOT EXISTS app_ai_spend (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              day_utc TEXT NOT NULL,
              tab_id TEXT NOT NULL,
              run_id TEXT NOT NULL,
              model TEXT NOT NULL,
              generation_id TEXT,
              cost_usd REAL NOT NULL CHECK (cost_usd >= 0),
              prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
              completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
              created_at INTEGER NOT NULL
            ) STRICT`;
            yield* sql`CREATE INDEX IF NOT EXISTS app_ai_spend_day_tab_idx
              ON app_ai_spend(day_utc, tab_id)`;
            const spendCutoffDayUtc = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)
              .toISOString()
              .slice(0, 10);
            yield* sql`DELETE FROM app_ai_spend WHERE day_utc < ${spendCutoffDayUtc}`;
            // Tabs shared by another desktop, their unsent input and the pairing
            // records were removed with guest sharing.
            yield* sql`DROP TABLE IF EXISTS guest_tabs`;
            yield* sql`DROP TABLE IF EXISTS guest_catalogs`;
            yield* sql`DROP TABLE IF EXISTS guest_recovery`;
            yield* sql`DROP TABLE IF EXISTS guest_folder_routes`;
            yield* sql`DELETE FROM preferences WHERE name IN ('guest-device', 'guest-peers', 'guest-settings', 'guest-catalog-version')`;
            yield* sql`PRAGMA user_version = 8`;
          }),
        ),
      );
      if (legacy !== null && !this.legacyApiKey)
        await unlink(join(this.directory, "settings.json"));
      this.maintenance = new DatabaseMaintenance(filename, "desktop.db");
    } catch (error) {
      await this.runtime.dispose();
      throw error;
    }
  }

  private async run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
    await this.maintenance?.idle();
    if (!this.runtime) throw new Error("Desktop preferences are not open.");
    return this.runtime.runPromise(effect);
  }

  async retroConfiguration(): Promise<RetroConfiguration> {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{
        document: string;
      }>`SELECT document FROM preferences WHERE name = 'retro-configuration'`,
    );
    const saved = row
      ? decode(RetroConfiguration, JSON.parse(row.document))
      : emptyRetroConfiguration();
    return withMemoryDestinations(
      machineRetroConfiguration(saved, await this.remotes()),
      await this.memory(),
    );
  }

  async saveRetroConfiguration(
    input: Extract<RetroCommand, { action: "configure" }>,
  ): Promise<RetroConfiguration> {
    return withMemoryDestinations(await this.storeRetroConfiguration(input), await this.memory());
  }

  private storeRetroConfiguration(
    input: Extract<RetroCommand, { action: "configure" }>,
  ): Promise<RetroConfiguration> {
    const requested = withoutMemoryDestinations(decode(RetroConfiguration, input.configuration));
    const sql = this.sql!;
    const payload = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const task = this.pending.then(() =>
      this.run(
        sql.withTransaction(
          Effect.gen(function* () {
            const [receipt] = yield* sql<{
              payload: string;
              document: string;
            }>`SELECT payload,document FROM retro_configuration_receipts WHERE request_id = ${input.requestId}`;
            if (receipt) {
              if (receipt.payload !== payload)
                return yield* Effect.fail(
                  new ScopeError(409, "This request ID was already used with different content."),
                );
              return decode(RetroConfiguration, JSON.parse(receipt.document));
            }
            const [row] = yield* sql<{
              document: string;
            }>`SELECT document FROM preferences WHERE name = 'retro-configuration'`;
            const prior = row
              ? decode(RetroConfiguration, JSON.parse(row.document))
              : emptyRetroConfiguration();
            const [memoryRow] = yield* sql<{
              document: string;
            }>`SELECT document FROM preferences WHERE name = 'memory'`;
            const memory = memoryRow
              ? decode(MemoryPreferences, JSON.parse(memoryRow.document))
              : emptyMemoryPreferences();
            const command = memory.enabled
              ? requested
              : {
                  ...requested,
                  memory: {
                    ...requested.memory,
                    destinations: [
                      ...requested.memory.destinations,
                      ...withoutMemoryDestinations(prior).memory.destinations.filter(
                        (destination) =>
                          destination.type === "okf" &&
                          requested.sources.some((source) => source.id === destination.sourceId) &&
                          !requested.memory.destinations.some(
                            (entry) => entry.id === destination.id,
                          ),
                      ),
                    ],
                  },
                };
            if (
              prior.version !== input.expectedVersion ||
              command.version !== input.expectedVersion
            )
              return yield* Effect.fail(
                new ScopeError(
                  409,
                  "Retrospective configuration changed. Read the current version.",
                ),
              );
            if (
              new Set(command.sources.map((s) => s.id)).size !== command.sources.length ||
              new Set(command.repositories.map((r) => r.repository)).size !==
                command.repositories.length ||
              new Set(command.memory.destinations.map((d) => d.id)).size !==
                command.memory.destinations.length
            )
              return yield* Effect.fail(
                new ScopeError(400, "Source, repository and destination IDs must be distinct."),
              );
            const [remoteRow] = yield* sql<{
              document: string;
            }>`SELECT document FROM preferences WHERE name = 'remotes'`;
            const remotes = remoteRow ? decode(Remotes, JSON.parse(remoteRow.document)) : [];
            const current = machineRetroConfiguration(prior, remotes);
            if (
              command.sources.length !== current.sources.length ||
              command.sources.some((source) => {
                const machine = current.sources.find((entry) => entry.id === source.id);
                return (
                  !machine ||
                  (source.location &&
                    JSON.stringify(source.location) !== JSON.stringify(machine.location))
                );
              })
            )
              return yield* Effect.fail(
                new ScopeError(
                  409,
                  "Retrospective machines changed. Read the current settings. Machines come from this desktop and its paired remotes.",
                ),
              );
            for (const source of command.sources)
              if (
                new Set(source.runtimes).size !== source.runtimes.length ||
                source.runtimes.length === 0
              )
                return yield* Effect.fail(
                  new ScopeError(400, "Configure distinct nonempty runtime selections."),
                );
            for (const destination of command.memory.destinations) {
              if (destination.type === "claude-memory" && destination.scope !== "project")
                return yield* Effect.fail(
                  new ScopeError(
                    400,
                    "Claude memory destinations require their project repository.",
                  ),
                );
              if (!command.sources.some((s) => s.id === destination.sourceId))
                return yield* Effect.fail(
                  new ScopeError(400, "Destination source is not configured."),
                );
              if ((destination.scope === "project") !== !!destination.repository)
                return yield* Effect.fail(
                  new ScopeError(
                    400,
                    "Project destinations require a repository; operator destinations omit it.",
                  ),
                );
            }
            const result = {
              ...machineRetroConfiguration(
                {
                  ...command,
                  sources: command.sources.map((source) => ({
                    ...source,
                    location: current.sources.find((machine) => machine.id === source.id)!.location,
                  })),
                },
                remotes,
              ),
              version: prior.version + 1,
            };
            yield* sql`INSERT INTO preferences(name,document) VALUES ('retro-configuration',${JSON.stringify(result)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`;
            yield* sql`INSERT INTO retro_configuration_receipts(request_id,payload,document) VALUES (${input.requestId},${payload},${JSON.stringify(result)})`;
            return result;
          }),
        ),
      ),
    );
    this.pending = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  async memory(): Promise<MemoryPreferences> {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{ document: string }>`SELECT document FROM preferences WHERE name = 'memory'`,
    );
    return row ? decode(MemoryPreferences, JSON.parse(row.document)) : emptyMemoryPreferences();
  }

  /** Whether the unified canvas toolbar is stowed, shared across every board and card. */
  async canvasToolbar(): Promise<CanvasToolbarState | null> {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{
        document: string;
      }>`SELECT document FROM preferences WHERE name = 'canvas-toolbar'`,
    );
    try {
      return row ? decode(CanvasToolbarState, JSON.parse(row.document)) : null;
    } catch {
      return null;
    }
  }

  saveCanvasToolbar(toolbar: CanvasToolbarState | null): Promise<void> {
    return this.enqueue(async () => {
      await this.run(
        toolbar
          ? this.sql!`INSERT INTO preferences(name, document) VALUES ('canvas-toolbar', ${JSON.stringify(toolbar)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`
          : this.sql!`DELETE FROM preferences WHERE name = 'canvas-toolbar'`,
      );
    });
  }

  /** Width and visibility of the card editor's chat panel, shared by every canvas card. */
  async canvasChatPanel(): Promise<ChatPanelState | null> {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{
        document: string;
      }>`SELECT document FROM preferences WHERE name = 'canvas-chat-panel'`,
    );
    try {
      return row ? decode(ChatPanelState, JSON.parse(row.document)) : null;
    } catch {
      return null;
    }
  }

  saveCanvasChatPanel(panel: ChatPanelState | null): Promise<void> {
    return this.enqueue(async () => {
      await this.run(
        panel
          ? this.sql!`INSERT INTO preferences(name, document) VALUES ('canvas-chat-panel', ${JSON.stringify(panel)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`
          : this.sql!`DELETE FROM preferences WHERE name = 'canvas-chat-panel'`,
      );
    });
  }

  async librarian(): Promise<LibrarianView> {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{ document: string }>`SELECT document FROM preferences WHERE name = 'librarian'`,
    );
    return row
      ? decode(LibrarianView, JSON.parse(row.document))
      : {
          version: 1,
          uiRevision: 0,
          view: "browse",
          query: "",
          directory: "",
          offset: 0,
          displayed: null,
          history: [],
          reminder: {
            enabled: true,
            dueAt: new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString(),
          },
        };
  }

  preserveMemoryPreferences(): Promise<void> {
    return this.enqueue(async () => {
      await this.run(
        this.sql!`INSERT OR IGNORE INTO preferences(name,document) SELECT 'librarian-memory-recovery',document FROM preferences WHERE name = 'memory'`,
      );
    });
  }

  async librarianReceipt(requestId: string, payload: string): Promise<LibrarianReply | undefined> {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{
        payload: string;
        document: string;
      }>`SELECT payload,document FROM librarian_receipts WHERE request_id = ${requestId}`,
    );
    if (!row) return;
    if (row.payload !== payload)
      throw new ScopeError(
        409,
        "This request ID was already used for another Librarian operation.",
      );
    return JSON.parse(row.document) as LibrarianReply;
  }

  saveLibrarian(
    next: LibrarianView,
    request?: { id: string; payload: string; reply: LibrarianReply },
  ): Promise<void> {
    return this.enqueue(async () => {
      const sql = this.sql!;
      await this.run(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO preferences(name,document) VALUES ('librarian',${JSON.stringify(next)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`;
            if (request) {
              yield* sql`INSERT INTO librarian_receipts(request_id,payload,document) VALUES (${request.id},${request.payload},${JSON.stringify(request.reply)})`;
            }
          }),
        ),
      );
    });
  }

  /** Applies one memory change; a null bundle root forgets that machine's registration. */
  saveMemory(change: {
    configuration?: MemoryConfiguration;
    bundle?: { machine: string; root: string | null; verifiedAt: string; repository: string };
  }): Promise<MemoryPreferences> {
    return this.enqueue(async () => {
      const [row] = await this.run(
        this.sql!<{ document: string }>`SELECT document FROM preferences WHERE name = 'memory'`,
      );
      const prior = row
        ? decode(MemoryPreferences, JSON.parse(row.document))
        : emptyMemoryPreferences();
      const bundles = { ...prior.bundles };
      if (change.bundle && (prior.repository ?? "") === change.bundle.repository) {
        const { machine, root, verifiedAt } = change.bundle;
        if (root === null) delete bundles[machine];
        else if (bundles[machine]?.root !== root) bundles[machine] = { root, verifiedAt };
      }
      const configuration = { ...prior, ...change.configuration };
      if (configuration.repository) delete configuration.localRoot;
      const next = decode(MemoryPreferences, {
        ...configuration,
        bundles:
          change.configuration?.repository !== undefined &&
          change.configuration.repository !== prior.repository
            ? {}
            : bundles,
      });
      if (JSON.stringify(next) !== JSON.stringify(prior))
        await this.run(
          this.sql!`INSERT INTO preferences(name, document) VALUES ('memory', ${JSON.stringify(next)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
        );
      return next;
    });
  }

  private async readProviderCredentials() {
    const secrets = { ...(await this.credentials.read()) };
    if (this.legacyApiKey) {
      if (!secrets.apiKey) {
        if (this.credentials.kind !== "keychain" || !this.decodeLegacySecret)
          throw new Error(
            "Open this desktop profile on macOS to migrate its saved credentials to Keychain.",
          );
        secrets.apiKey = await this.decodeLegacySecret(Buffer.from(this.legacyApiKey, "base64"));
        await this.credentials.write(secrets);
      }
      await unlink(join(this.directory, "settings.json"));
      this.legacyApiKey = undefined;
    }
    this.hasApiKey = Boolean(secrets.apiKey);
    this.credentialError = undefined;
    return secrets;
  }

  providerSettings(): Promise<SettingsView> {
    return this.enqueue(async () => {
      try {
        await this.readProviderCredentials();
      } catch {
        this.credentialError = "Key status is unavailable. Retry to request access again.";
      }
      return this.settings();
    });
  }

  onSettingsChanged(listener: (settings: SettingsView) => void): () => void {
    this.settingsListeners.add(listener);
    return () => {
      this.settingsListeners.delete(listener);
    };
  }

  settings(): SettingsView {
    return {
      voiceGenerationEnabled: this.saved.voiceGenerationEnabled ?? false,
      appModelsEnabled: this.appModels.enabled,
      appModelRoles: { ...this.appModels.models },
      appModelsDailyCapUsd: this.appModels.dailyCapUsd,
      cardChatEnabled: this.cardChatEnabled,
      cardChatProgram: this.cardChatProgram,
      hasApiKey: this.hasApiKey,
      keyStorage: this.credentials.kind,
      ...(this.credentialError ? { credentialError: this.credentialError } : {}),
    };
  }

  secret(name: "apiKey"): Promise<string | undefined> {
    return this.enqueue(async () => {
      return (await this.readProviderCredentials())[name];
    });
  }

  private enqueue<A>(write: () => Promise<A>): Promise<A> {
    const task = this.pending.then(write);
    this.pending = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  saveSettings(value: SettingsUpdate): Promise<SettingsView> {
    return this.enqueue(async () => {
      const input = decodeSettingsUpdate(value);
      const next = { ...this.saved };
      if (input.voiceGenerationEnabled !== undefined)
        next.voiceGenerationEnabled = input.voiceGenerationEnabled;
      if (input.removeApiKey && input.apiKey)
        throw new Error("Choose either replacing or removing the key.");
      if (input.apiKey !== undefined || input.removeApiKey) {
        const secrets = await this.readProviderCredentials();
        if (input.removeApiKey) delete secrets.apiKey;
        const secret = input.apiKey?.trim();
        if (secret !== undefined) {
          if (!secret || /[\r\n]/.test(secret)) throw new Error("Enter a key on one line.");
          secrets.apiKey = secret;
        }
        await this.credentials.write(secrets);
        this.hasApiKey = Boolean(secrets.apiKey);
      }
      await this.run(
        this.sql!`UPDATE preferences SET document = ${JSON.stringify(next)} WHERE name = 'settings'`,
      );
      if (input.cardChatEnabled !== undefined) {
        const document = JSON.stringify({ enabled: input.cardChatEnabled });
        await this.run(
          this.sql!`INSERT INTO preferences(name, document) VALUES ('card-chat', ${document}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
        );
        this.cardChatEnabled = input.cardChatEnabled;
      }
      if (input.cardChatProgram !== undefined) {
        const document = JSON.stringify(input.cardChatProgram);
        await this.run(
          this.sql!`INSERT INTO preferences(name, document) VALUES ('card-chat-program', ${document}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
        );
        this.cardChatProgram = input.cardChatProgram;
      }
      if (
        input.appModelsEnabled !== undefined ||
        input.appModelRoles !== undefined ||
        input.appModelsDailyCapUsd !== undefined
      ) {
        const nextAppModels: AppModelsPreferenceType = {
          enabled: input.appModelsEnabled ?? this.appModels.enabled,
          models: input.appModelRoles
            ? {
                fast: normalizeOpenRouterModelId(input.appModelRoles.fast, "Fast model"),
                smart: normalizeOpenRouterModelId(input.appModelRoles.smart, "Smart model"),
              }
            : { ...this.appModels.models },
          dailyCapUsd:
            input.appModelsDailyCapUsd !== undefined
              ? normalizeSpendCapUsd(input.appModelsDailyCapUsd, "Global daily spend cap")
              : this.appModels.dailyCapUsd,
        };
        const document = JSON.stringify(nextAppModels);
        await this.run(
          this.sql!`INSERT INTO preferences(name, document) VALUES ('app-models', ${document}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
        );
        this.appModels = nextAppModels;
      }
      this.saved = next;
      const view = this.settings();
      for (const listener of this.settingsListeners) {
        try {
          listener(view);
        } catch {
          // Isolate listener errors.
        }
      }
      return view;
    });
  }

  recordAppAiSpend(entry: {
    readonly dayUtc: string;
    readonly tabId: string;
    readonly runId: string;
    readonly model: string;
    readonly generationId: string | null;
    readonly costUsd: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly createdAt: number;
  }): Promise<void> {
    const costUsd = Math.max(0, Number.isFinite(entry.costUsd) ? entry.costUsd : 0);
    const promptTokens = Math.max(0, Math.round(entry.promptTokens));
    const completionTokens = Math.max(0, Math.round(entry.completionTokens));
    return this.enqueue(async () => {
      await this.run(
        this.sql!`INSERT INTO app_ai_spend(
          day_utc, tab_id, run_id, model, generation_id, cost_usd, prompt_tokens, completion_tokens, created_at
        ) VALUES (
          ${entry.dayUtc}, ${entry.tabId}, ${entry.runId}, ${entry.model}, ${entry.generationId},
          ${costUsd}, ${promptTokens}, ${completionTokens}, ${entry.createdAt}
        )`,
      );
    });
  }

  readAppAiDailySpend(
    tabId: string,
    dayUtc: string,
  ): Promise<{ globalUsd: number; appUsd: number }> {
    return this.enqueue(async () => {
      const [row] = await this.run(
        this.sql!<{
          global_usd: number | null;
          app_usd: number | null;
        }>`SELECT
            COALESCE(SUM(cost_usd), 0) AS global_usd,
            COALESCE(SUM(CASE WHEN tab_id = ${tabId} THEN cost_usd ELSE 0 END), 0) AS app_usd
          FROM app_ai_spend
          WHERE day_utc = ${dayUtc}`,
      );
      return {
        globalUsd: Number(row?.global_usd ?? 0),
        appUsd: Number(row?.app_usd ?? 0),
      };
    });
  }

  voiceRows(): Promise<
    readonly { request_id: string; payload_hash: string; expires_at: number; receipt: string }[]
  > {
    return this.enqueue(() =>
      this.run(
        this.sql!<{
          request_id: string;
          payload_hash: string;
          expires_at: number;
          receipt: string;
        }>`SELECT request_id, payload_hash, expires_at, receipt FROM voice_requests`,
      ),
    );
  }

  saveVoice(
    requestId: string,
    payloadHash: string,
    expiresAt: number,
    receipt: string,
    audio?: Buffer,
  ): Promise<void> {
    return this.enqueue(async () => {
      await this.run(this.sql!`INSERT INTO voice_requests(request_id, payload_hash, expires_at, receipt, audio)
        VALUES (${requestId}, ${payloadHash}, ${expiresAt}, ${receipt}, ${audio ?? null})
        ON CONFLICT(request_id) DO UPDATE SET receipt = excluded.receipt,
        audio = COALESCE(excluded.audio, voice_requests.audio)`);
    });
  }

  voiceAudio(requestId: string): Promise<Uint8Array | null> {
    return this.enqueue(async () => {
      const [row] = await this.run(
        this.sql!<{
          audio: Uint8Array | null;
        }>`SELECT audio FROM voice_requests WHERE request_id = ${requestId}`,
      );
      return row?.audio ?? null;
    });
  }

  expireVoice(now: number): Promise<void> {
    return this.enqueue(async () => {
      await this.run(this.sql!`DELETE FROM voice_requests WHERE expires_at <= ${now}`);
    });
  }

  get credentialStorage(): CredentialStore["kind"] {
    return this.credentials.kind;
  }

  saveWorkspaceLayout(workspace: Workspace): Promise<void> {
    const layout = {
      groups: workspace.groups,
      selected: workspace.selected,
      order: workspace.tabs.map((tab) => tab.id),
    };
    return this.enqueue(async () => {
      await this.run(
        this.sql!`INSERT INTO preferences(name, document) VALUES ('workspace_layout', ${JSON.stringify(layout)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
      );
    });
  }

  async remotes(): Promise<Remote[]> {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{ document: string }>`SELECT document FROM preferences WHERE name = 'remotes'`,
    );
    return row ? [...decode(Remotes, JSON.parse(row.document))] : [];
  }

  async remoteToken(id: string): Promise<string | undefined> {
    await this.pending;
    return (await this.credentials.read()).remoteTokens?.[id];
  }

  saveRemote(value: Remote, token?: string): Promise<void> {
    const remote = decode(Remote, value);
    if (token !== undefined) decode(RemoteToken, token);
    return this.enqueue(async () => {
      const [row] = await this.run(
        this.sql!<{ document: string }>`SELECT document FROM preferences WHERE name = 'remotes'`,
      );
      const remotes = row ? [...decode(Remotes, JSON.parse(row.document))] : [];
      if (token !== undefined) {
        const secrets = await this.credentials.read();
        await this.credentials.write({
          ...secrets,
          remoteTokens: { ...secrets.remoteTokens, [remote.id]: token },
        });
      }
      const next = [...remotes.filter((item) => item.id !== remote.id), remote];
      await this.run(
        this.sql!`INSERT INTO preferences(name, document) VALUES ('remotes', ${JSON.stringify(next)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
      );
    });
  }

  removeRemote(id: string): Promise<void> {
    return this.enqueue(async () => {
      const [row] = await this.run(
        this.sql!<{ document: string }>`SELECT document FROM preferences WHERE name = 'remotes'`,
      );
      const remotes = row ? [...decode(Remotes, JSON.parse(row.document))] : [];
      const secrets = await this.credentials.read();
      const remoteTokens = { ...secrets.remoteTokens };
      delete remoteTokens[id];
      await this.credentials.write({ ...secrets, remoteTokens });
      await this.run(
        this.sql!`UPDATE preferences SET document = ${JSON.stringify(remotes.filter((item) => item.id !== id))} WHERE name = 'remotes'`,
      );
    });
  }

  async legacyWorkspace(): Promise<Workspace | null> {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{ document: string }>`SELECT document FROM preferences WHERE name = 'workspace'`,
    );
    return row ? importWorkspace(JSON.parse(row.document)) : null;
  }

  async closedArtifacts(): Promise<string[]> {
    const [row] = await this.run(
      this.sql!<{ document: string }>`SELECT document FROM preferences WHERE name = 'workspace'`,
    );
    return row ? importedClosedArtifacts(JSON.parse(row.document)) : [];
  }

  async layout(): Promise<
    (Pick<Workspace, "groups" | "selected"> & { order?: readonly string[] }) | null
  > {
    await this.pending;
    const [row] = await this.run(
      this.sql!<{
        document: string;
      }>`SELECT document FROM preferences WHERE name = 'workspace_layout'`,
    );
    return row
      ? decode(
          Schema.Struct({
            groups: Schema.Array(TabGroup),
            selected: Schema.NullOr(Uuid),
            order: Schema.optionalKey(Schema.Array(Uuid)),
          }),
          JSON.parse(row.document),
        )
      : null;
  }

  moveLayoutTabToEnd(id: string): Promise<void> {
    return this.enqueue(async () => {
      await this.run(moveLayoutTabToEnd(this.sql!, id));
    });
  }

  saveLayout(layout: Pick<Workspace, "groups" | "selected">): Promise<void> {
    return this.enqueue(async () => {
      await this.run(
        this.sql!`INSERT INTO preferences(name, document) VALUES ('workspace_layout', ${JSON.stringify(layout)}) ON CONFLICT(name) DO UPDATE SET document = excluded.document`,
      );
    });
  }

  finishTabImport(): Promise<void> {
    return this.enqueue(async () => {
      const sql = this.sql!;
      await this.run(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM preferences WHERE name = 'workspace'`;
          }),
        ),
      );
    });
  }

  async close(): Promise<void> {
    await this.maintenance?.close();
    await this.pending;
    await this.runtime?.dispose();
  }
}

function moveLayoutTabToEnd(sql: SqliteClient.SqliteClient, id: string) {
  return Effect.gen(function* () {
    const [row] = yield* sql<{
      document: string;
    }>`SELECT document FROM preferences WHERE name = 'workspace_layout'`;
    if (!row) return;
    const layout = JSON.parse(row.document);
    if (!Array.isArray(layout.order)) return;
    const order = [...decode(Schema.Array(Uuid), layout.order).filter((entry) => entry !== id), id];
    yield* sql`UPDATE preferences SET document = ${JSON.stringify({ ...layout, order })} WHERE name = 'workspace_layout'`;
  });
}
