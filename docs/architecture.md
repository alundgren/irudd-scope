# Architecture

Scope stores artifacts from coding agents and displays them in a macOS or Windows 11 x64
desktop workspace. The desktop owns persisted truth. Direct publication requires an awake
computer running Scope; an optional paired hub relays requests over a desktop-initiated
connection and temporarily buffers opted-in publications while the desktop is offline. Scope
does not orchestrate coding sessions; the only agent process it launches is the person's own
opted-in CLI inside isolated card chat.

```mermaid
flowchart LR
    CLI[packages/cli] -->|loopback HTTP| Desktop[apps/desktop: Electron main]
    Remote[Remote CLI] -->|private HTTPS| Desktop
    Remote -->|loopback HTTP| Hub[apps/hub]
    Desktop -->|opens private HTTPS relay| Hub
    Hub -->|requests on existing relay| Desktop
    Hub --> HubSettings[hub.db: configuration, credential hashes, and buffered publications]
    Desktop --> Artifacts[scope.db: tabs, artifacts, drafts, and bytes]
    Desktop --> Preferences[desktop.db: settings, workspace layout, speech requests, and harness scans]
    Desktop --> Keychain[macOS Keychain]
    Desktop --> DPAPI[Windows DPAPI]
    DPAPI -->|encrypted credentials| Preferences
    Desktop <-->|validated IPC| UI[Workspace host and built-in tab plugins]
    Desktop -->|speech and app AI requests| Provider[OpenRouter]
```

## Package and subsystem boundaries

Dependencies point from each app and CLI toward `packages/protocol`. Apps never import one
another's source, desktop and CLI never import hub internals, and no app imports build-tool
code from `tools/` at runtime.

- **`packages/protocol`**: Shared validated schemas, wire formats, limits, discovery contract,
  and HTTP client. Imports no app, filesystem, Electron, or provider code.
- **`apps/desktop`**: Owns SQLite persistence, loopback publishing API, OS credentials,
  desktop-initiated hub relays, provider calls, and the human workspace. Electron main owns
  databases, native APIs, secrets, and IPC validation; the sandboxed React renderer owns the
  workspace host, built-in tab views, settings, and shared controls.
- **`apps/hub`**: Optional authenticated forwarding and temporary offline publication buffer on
  a remote Linux host behind Tailscale Serve. Holds no provider credentials, makes no provider
  calls, and never initiates connections to the desktop.
- **`packages/cli`**: File kind detection, inexpensive provenance, local and remote
  publication, remote setup/pairing, and coding-session notification adapters over the protocol
  client. Never reads agent transcripts or launches coding agents.
- **Supporting libraries (`packages/*`)**:
  - `packages/folder`: Contained listings, reads, `.gitignore` rules, watching, search, and
    staged atomic writes shared by desktop main (local) and hub (remote) without SQLite.
  - `packages/sqlite`: Out-of-process SQLite shrinking and maintenance scheduling shared by
    desktop and hub without owning application records.
  - `packages/memory-sync`: Local `irudd-okf` CLI operations and optional Git/GitHub sync
    serialization using each machine's own `gh` login.
  - `packages/harnesses`: Read-only, symlink-safe detection and non-secret scanning of local
    coding agent harnesses.
  - `packages/sessions`: Out-of-process, read-only inspection of local T3 Code history and
    harness logs on demand without persisting results.

## Trust and security boundaries

- **Main vs. sandboxed renderer**: The workspace renderer runs without Node integration. Its
  preload exposes only named operations (no arbitrary filesystem, shell, fetch, or secret
  reads), and main validates every IPC caller and input. Artifact views receive content and
  metadata, never credentials. Because unrestricted published HTML shares the workspace origin,
  card chat runs in a separate `WebContentsView` with its own preload, and main accepts chat
  operations only from that view's main frame.
- **OS credential storage**: Provider keys and remote connection credentials stay in main.
  macOS uses profile-specific Keychain entries (certificate-signed builds route access through
  a separately signed native credential helper whose build hash survives ordinary updates;
  ad-hoc and checkout builds access Keychain directly). Windows uses Electron `safeStorage`
  with per-user DPAPI stored encrypted in `desktop.db` with no plaintext fallback. Linux and
  isolated dev sessions keep credentials in process memory. Plaintext keys never enter SQLite,
  the hub, the renderer, app VFS storage, app frames, or artifacts.
- **Loopback and relay authentication**: Desktop and hub publishing listeners bind to loopback
  only with bearer tokens in private discovery files. Paired hubs separate local publishing
  tokens from desktop connection credentials and store only hashes in `hub.db`. One-time
  pairing exchanges a short-lived secret for a connection credential held in the desktop's
  protected store. Desktop main opens every private HTTPS relay connection to each paired hub,
  so remote hosts need no inbound route to the desktop.
- **Published HTML vs. sandboxed app iframes**: Published HTML artifacts (and Folder HTML
  previews) are trusted agent output rendered without an iframe sandbox or injected CSP;
  top-level HTTP(S) navigation and popups redirect to the default browser, while Markdown
  strips raw HTML and renders links and images as plain text. Standalone `app` and prototype
  frames run in sandboxed `about:srcdoc` iframes with opaque origins, no preload, no access to
  `window.scope` or IPC, strict `default-src 'none'` CSP allowing only the separate
  CORS-enabled `scope://ui-sdk/` bundle host (isolated from `scope://app/`), a
  `will-frame-navigate` backstop blocking non-`about:srcdoc` navigations, and a host-generated
  per-mount channel nonce validated on every `postMessage` in both directions.
- **Main-owned app capabilities and spend caps**: Sandboxed apps declare requested
  capabilities, but desktop main owns grants, configuration, enforcement, confirmation guards,
  and an append-only capability activity log across external links, floating windows, private
  per-app VFS, read-only GitHub workspace data, AI model runs, and web search. AI and
  web-search runs execute in main under host-enforced per-run, per-app daily, and global daily
  spend caps and abort immediately without retry on reload, close, or revocation. Offscreen and
  preview runs use ephemeral fixtures with no main registration, network access, or persisted
  writes.

## Core invariants and data flow

### SQLite ownership

Scope persists all owned state in SQLite—never filesystem blob stores, JSON settings files, or
renderer `localStorage`:

- **`scope.db` (desktop)**: Workspace tabs, artifact metadata, content-addressed SHA-256 blobs
  with per-tab reference counts, drafts, and tab-owned plugin or app records (including
  per-app VFS, capability grants/logs, and repository caches) linked by foreign keys with
  cascading deletion.
- **`desktop.db` (desktop)**: Desktop preferences, workspace layout and groups, encrypted
  Windows credentials, speech receipts and audio, harness scans, Librarian runs, and app AI
  spend tracking.
- **`hub.db` (optional paired hub)**: Hub configuration, credential hashes, remote update
  status, up to 50 buffered pending publications, and up to 1,000 recently observed artifact
  metadata records (both expiring after 48 hours). Delivered artifacts belong to the desktop.

### Publication, plugins, and workspace events

Publication follows a tab-first flow: a tab commits before content uploads attach to it, and
revision checks share the SQLite transaction with metadata writes so stale or offline buffered
updates never overwrite newer desktop content. Live SSE notifications serialize with commits
and carry no replay; reconnecting consumers re-read current state. Shutdown flushes pending
renderer writes before exiting.

Built-in plugins live under `apps/desktop/src/plugins/` with their views, state contracts, and
main handlers together. Plugins never import one another or registries (enforced by lint);
shared layers (workspace host, library, capabilities, prototype runtime, card chat, and shared
renderer controls) live at the top level under `apps/desktop/src/`. Workspace domain events
route transiently to other open tabs in the same group with no sender echo or replay.

### Tab categories and Trashcan retention

Every tab belongs to one of three lifecycle categories:

- **`builtin`**: Single-instance workspace controls (Memory/Librarian, Prompts, Sketchpad,
  Harnesses, Agent sessions)—always permanent, type-locked, excluded from the drawer, and
  never trashable.
- **`app`**: Multi-instance, always permanent, type-locked apps (standalone apps, PR inboxes,
  GitHub workspaces)—normal close hides to the drawer; explicit trash moves to Trashcan.
- **Document and artifact tabs**: Files, folders, plans, retros, and canvases—support
  permanence toggles, with temporary tabs entering Trashcan after 24 hours outside the strip.

Moving a trashable tab to Trashcan cancels active background sync or chats while retaining its
records, drafts, and reserved name for 7 days. Restoring preserves its UUID, permanence, and
local data. Expiration or explicit emptying cascades deletion across tab-owned tables in one
transaction while keeping shared blobs until the last tab reference disappears. CLI and HTTP
API deletion removes tabs immediately.
