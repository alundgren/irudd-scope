import { PullRequestsStateChange, PullRequestStateChange } from "./pull-requests-state.ts";
import { WorkspaceStateChange, WorkspaceNodeStateChange } from "./github-workspace-state.ts";
import * as Schema from "effect/Schema";

export const MAX_CONTENT_BYTES = 32 * 1024 * 1024;
export const MAX_METADATA_BYTES = 16 * 1024;
export const DEFAULT_PORT = 43120;
export const DEFAULT_CONNECTION_FILE = ".config/irudd-scope/desktop.json";

export function defaultConnectionFile(platform: string, home: string, localAppData?: string) {
  return platform === "win32"
    ? `${localAppData || `${home}\\AppData\\Local`}\\irudd-scope\\desktop.json`
    : `${home}/${DEFAULT_CONNECTION_FILE}`;
}

export const LocalConnection = Schema.Struct({
  version: Schema.Literal(1),
  endpoint: Schema.String.check(Schema.isMaxLength(2048)),
  token: Schema.String.check(
    Schema.isMinLength(24),
    Schema.isMaxLength(2048),
    Schema.isPattern(/^[a-zA-Z0-9_-]+$/),
  ),
});
export type LocalConnection = typeof LocalConnection.Type;

export function decodeLocalConnection(input: unknown): LocalConnection {
  try {
    const connection = decode(LocalConnection, input);
    const endpoint = validateEndpoint(connection.endpoint);
    const url = new URL(endpoint);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
      throw new Error("Expected a local endpoint.");
    return { ...connection, endpoint };
  } catch {
    throw new Error(
      "Invalid local Scope connection file. Restore it or remove it with Scope closed.",
    );
  }
}

export const ArtifactId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
);
export const ArtifactName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,127}$/));
export const BlobId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const ArtifactKind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/));
export type ArtifactKind = typeof ArtifactKind.Type;
const ShortText = Schema.String.check(Schema.isMaxLength(512));
export const Source = Schema.Struct({
  host: Schema.optionalKey(ShortText),
  agent: Schema.optionalKey(ShortText),
  repo: Schema.optionalKey(ShortText),
  worktree: Schema.optionalKey(ShortText),
  branch: Schema.optionalKey(ShortText),
  sessionId: Schema.optionalKey(ShortText),
  cwd: Schema.optionalKey(ShortText),
});
export type Source = typeof Source.Type;
export const Revision = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const Fields = {
  name: Schema.optionalKey(ArtifactName),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  kind: ArtifactKind,
  blob: BlobId,
  fileName: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(255),
    // oxlint-disable-next-line no-control-regex -- Download filenames must exclude control characters.
    Schema.isPattern(/^[^/\\\u0000-\u001f]+$/),
  ),
  mediaType: Schema.String.check(
    Schema.isPattern(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/),
    Schema.isMaxLength(128),
  ),
  source: Schema.optionalKey(Source),
};
export const PublicationTabId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
);
export const PublicationRequest = Schema.Struct({ expectedRevision: Revision });
export const PublicationReceipt = Schema.Struct({ tabId: PublicationTabId });
export const ArtifactWrite = Schema.Struct({
  ...Fields,
  expectedRevision: Revision,
  tabId: PublicationTabId,
});
export type ArtifactWrite = typeof ArtifactWrite.Type;
export const Artifact = Schema.Struct({
  ...Fields,
  id: ArtifactId,
  revision: Revision,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_CONTENT_BYTES })),
});
export type Artifact = typeof Artifact.Type;
export const MAX_BUFFERED_TABS = 50;
export const BUFFERED_TAB_TTL_MS = 48 * 60 * 60 * 1000;
export const UPDATE_BASE_HEADER = "Scope-Update-Base";
export const QueuedPublication = Schema.Struct({
  id: ArtifactId,
  queued: Schema.Literal(true),
  expiresAt: Schema.String,
});
export type QueuedPublication = typeof QueuedPublication.Type;
export const PublicationResult = Schema.Union([Artifact, QueuedPublication]);
export type PublicationResult = typeof PublicationResult.Type;
export const HubQueue = Schema.Struct({
  limit: Schema.Literal(MAX_BUFFERED_TABS),
  items: Schema.Array(
    Schema.Struct({
      id: ArtifactId,
      expiresAt: Schema.String,
      title: Schema.optionalKey(Schema.String),
      status: Schema.Literals(["staging", "queued", "blocked"]),
      error: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type HubQueue = typeof HubQueue.Type;
export const ArtifactPage = Schema.Struct({
  items: Schema.Array(Artifact),
  next: Schema.NullOr(ArtifactId),
});
export const BlobReceipt = Schema.Struct({ blob: BlobId });
export const DeleteReceipt = Schema.Struct({ id: ArtifactId, deleted: Schema.Boolean });
export type DeleteReceipt = typeof DeleteReceipt.Type;
export const PullRequestsEvent = Schema.Struct({
  type: Schema.Literal("pull-requests"),
  name: ArtifactName,
  id: ArtifactId,
  generation: Revision,
  tabId: Schema.optionalKey(PublicationTabId),
  stateChange: Schema.optionalKey(PullRequestsStateChange),
  prStateChange: Schema.optionalKey(PullRequestStateChange),
});
export type PullRequestsEvent = typeof PullRequestsEvent.Type;
export const GitHubWorkspaceEvent = Schema.Struct({
  type: Schema.Literal("github-workspace"),
  name: ArtifactName,
  id: ArtifactId,
  generation: Revision,
  tabId: Schema.optionalKey(PublicationTabId),
  stateChange: Schema.optionalKey(WorkspaceStateChange),
  nodeStateChange: Schema.optionalKey(WorkspaceNodeStateChange),
});
export type GitHubWorkspaceEvent = typeof GitHubWorkspaceEvent.Type;
export const RetroEvent = Schema.Struct({
  type: Schema.Literal("retro"),
  name: ArtifactName,
  id: ArtifactId,
  tabId: PublicationTabId,
  version: Revision,
  event: Schema.Literals(["changed", "decision", "comment", "request", "finished"]),
});
export type RetroEvent = typeof RetroEvent.Type;
export const PromptEvent = Schema.Struct({
  type: Schema.Literal("prompts"),
  workspaceRevision: Revision,
  libraryRevision: Revision,
  workspaceChanged: Schema.Boolean,
  libraryChanged: Schema.Boolean,
});
export type PromptEvent = typeof PromptEvent.Type;
export const LiveEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("artifact"), artifact: Artifact }),
  Schema.Struct({ type: Schema.Literal("deleted"), id: ArtifactId }),
  PullRequestsEvent,
  GitHubWorkspaceEvent,
  RetroEvent,
  PromptEvent,
]);
export type LiveEvent = typeof LiveEvent.Type;
const LIVE_EVENT_TYPES = new Set([
  "ready",
  "artifact",
  "deleted",
  "pull-requests",
  "github-workspace",
  "retro",
  "prompts",
]);
// Older desktops can send event types this version no longer reads, such as removed diagram and plan events.
export function decodeLiveEvent(value: unknown): LiveEvent | undefined {
  if (
    value &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    !LIVE_EVENT_TYPES.has(value.type)
  )
    return undefined;
  return decode(LiveEvent, value);
}

export {
  MAX_APPS_REQUEST_BYTES,
  MAX_APPS_REPLY_BYTES,
  MAX_APP_DRIVE_RESULT_BYTES,
  AppTabId,
  AppMode,
  AppWindowId,
  AppCapabilityFlags,
  AppSummary,
  AppWebMcpTool,
  AppWindowTools,
  AppDriveStep,
  AppDriveQuery,
  AppDriveKind,
  AppVfsCommand,
  AppsCommand,
  AppsReply,
} from "./apps.ts";
export class ScopeError extends Error {
  readonly status: number;
  /** A route-specific error code from the response body, such as a folder error code. */
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ScopeError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export function decode<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  input: unknown,
): S["Type"] {
  return Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(input);
}

export function validateArtifactContent(artifact: Pick<Artifact, "kind" | "mediaType">): void {
  const accepted: Record<string, readonly string[] | null> = {
    text: ["text/plain"],
    markdown: ["text/markdown"],
    html: ["text/html"],
    plan: ["text/html", "application/json"],
    retro: ["text/html"],
    "pull-requests": ["text/html"],
    "github-workspace": ["text/html"],
    image: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"],
    file: null,
    excalidraw: ["application/vnd.excalidraw+json"],
  };
  if (
    Object.hasOwn(accepted, artifact.kind) &&
    accepted[artifact.kind] &&
    !accepted[artifact.kind]?.includes(artifact.mediaType)
  ) {
    throw new ScopeError(400, "The media type does not match the artifact kind.");
  }
}

export function validateEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Use HTTPS, or HTTP on loopback, without URL credentials or query parameters.");
  }
  if (url.pathname !== "/") throw new Error("Use the Scope origin without a path.");
  return url.origin;
}
