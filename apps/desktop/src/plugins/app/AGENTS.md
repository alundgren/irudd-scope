# App plugin

An `app` tab is a standalone, always-permanent, fixed-type interactive app backed by a single
`prototype` record card at fixed `card_id = "app"` (`APP_CARD_ID`) in `library/canvas-store.ts`
(`ON DELETE CASCADE` directly from `live_tabs.id`, with no `canvas_boards` row).
Normal close (`Cmd+W` / `×`) hides it to the drawer; explicit trash actions move it to the 7-day
Trashcan, stop any active chat session, and cascade deletion of its records, history, chat rows,
and chat working folder when emptied or expired.

- `contract.ts` defines `AppTabState` (`mode: "edit" | "use"`, optional `viewport`),
  `appTabContract`, `CreateAppRequest`, and `PromotePrototypeRequest`.
- `main.ts` registers `scope:create-app`, `scope:promote-prototype-to-app`,
  `scope:app-capability-invoke` (kept separate for untrusted app frame capability calls with
  synchronous slot reservation before `await`), and `scope:app-command` (decoded through the
  typed `AppCommand` Effect Schema discriminated union covering capabilities read/set/log/confirm,
  frame registration, active-tab tracking, person-only VFS operations, migration/checkpoint/staging
  actions, WebMCP tool reporting, live-drive results/confirm state/stop/trace, and AI run abort).
  Main pushes app updates to the renderer through one `scope:app-event` channel (`AppEvent` union).
  All handlers are backed by `../../capabilities/service.ts`,
  `../../capabilities/migrations/service.ts`, `library/app-capability-store.ts`,
  `library/app-vfs-store.ts`, and `library/app-migration-store.ts`.
- `ipc-client.ts` wraps `window.scope.app.{command, onEvent, invokeCapability}` in typed helpers
  for renderer components under `plugins/app/`, multiplexing `window.scope.app.onEvent` across
  renderer subscribers so opening many app tabs keeps one underlying IPC listener.
- `frame-session.ts` owns the plain non-React `AppFrameSession` controller consumed by
  `frame-host.ts` (`useAppCapabilitiesHost`) via `useSyncExternalStore`, registering a single
  `window` `postMessage` listener per mounted `app` tab for both prototype lifecycle messages
  (`prototype:ready`, `prototype:navigate`, `prototype:error`, `prototype:result`, and outgoing
  `prototype:screen`) and capability / live-drive / link-preview traffic, plus `setTabActive`
  reporting.
- `use-app-migration.ts` owns migration status fetching (tagged by `contentSignature`),
  `safeReadOnly` gating, dry-run/apply/staging actions, checkpoint restore/delete confirmation
  state, and `revertToMatchedCode`.
- `view.tsx`, `toolbar.tsx`, `capabilities-popover.tsx`, `migration-banner.tsx`,
  `debug-console.tsx`, `console-activity-tab.tsx`, `console-files-tab.tsx`,
  `console-file-tree.tsx`, `console-file-editor.tsx`, `console-file-history.tsx`,
  `console-checkpoints-panel.tsx`, `console-ui-tab.tsx`, `debug-console-model.ts`,
  `ipc-client.ts`, `frame-session.ts`, `frame-host.ts`, and `use-app-migration.ts` import shared
  record hooks, prototype HTML assembly, sandbox/CSP constants, `ChatSlot`,
  `renderer/file-views.tsx`, and shared capability/window components from `../../canvas-records/`,
  `../../prototype/`, `../../card-chat/`, `../../renderer/`, and `../../capabilities/` — never
  from `../canvas/`, `../folder/`, `../github-workspace/`, or `../pull-requests/`.
- `view.tsx` registers its `Cmd+K` Current tab commands (`Edit app` / `Use app`, `App capabilities`,
  and `Open Console` / `Close Console`) through `TabContext.setTabCommands` (omitting capabilities
  and console while in fullscreen View/Present mode, and switching Use to Edit before opening
  Capabilities).
- The collapsible Debug Console docks at the bottom of the left app column (clear of `ChatSlot`),
  toggles from the Edit-mode toolbar or `Cmd+K` (`Open Console` / `Close Console`) in Edit and
  Use modes, and closes automatically when entering fullscreen View/Present. Its Files tab stays
  hidden unless `vfs` is granted, always previews HTML/SVG as source text (never unsandboxed HTML),
  and routes all writes, deletes, exports, and restores through person-scoped main IPCs recording
  `author: "person"` in both `app_vfs_revisions` and `app_capability_log`.
- Every mounted main or floating app frame gets a fresh per-mount `channel` nonce in
  `assemblePrototypeHtml`, registers its `about:srcdoc` frame with main under a `will-frame-navigate`
  backstop, validates `channel` on every `postMessage` in both directions (including live
  `prototype:snapshot` inspection, WebMCP tool registration, live UI driving, `data-agent-confirm`
  prompts, and runtime error reporting), and tracks main and floating window WebMCP tools separately.
- While a live UI drive (from built-in chat `use_app` or external `POST /v1/apps` / CLI) is running
  on an `app` tab, `AppView` renders an **"Agent is driving this app"** banner with a **Stop**
  button that immediately aborts the active drive and any pending `data-agent-confirm` or Option A
  external-link confirmation. Only one driver can drive an `app` tab at a time, and `edit_prototype`
  is refused until the live drive ends. Every driven step carries a `causeId` until the frame
  settles, linking downstream capability calls in `app_capability_log` and streaming live action
  traces to the Debug Console's `UI & Errors` tab.
- `meta.api` and `meta.capabilities` are requests only; actual grants live in `app_capabilities`
  and are toggled only by the person through the Edit-mode Capabilities popover (also reachable via
  `Cmd+K` → `App capabilities`). Enabling `vfs` grants the app frame `@scope/app`'s `vfs` client
  and offers `vfs_*` file tools to built-in app chat, strictly scoped to that tab's SQLite VFS.
  Enabling `github-workspace` automatically enables `external-links` and `vfs`, reveals the
  host-owned repository (`owner/name`) and optional Project v2 board configuration form in the
  Capabilities popover (never modifiable by app JS), streams read-only facts to `@scope/app`'s
  `githubWorkspace` client, offers bounded read-only `github_*` tools to built-in app chat, and
  cancels active sync immediately when revoked or trashed. Enabling `ai` reveals per-run and
  per-app daily spend caps plus optional `fast`/`smart` OpenRouter model overrides in the
  Capabilities popover (host-owned, never modifiable by app JS), streams `ai.run` / `ai.complete`
  events over the channel-nonce bridge while the tab is active, and records grouped run entries
  with linked `causeId` tool calls in the Debug Console Activity tab. Enabling `web-search`
  automatically enables `ai` and exposes the bounded `web_search` tool inside
  `ai.run({ tools: ["web_search"] })` under the same spend caps. `external-links` exposes
  host-owned prompt policy (`agent-confirm` vs `always-confirm`) and optional `allowedDomains` in
  the Capabilities popover (with a calm recommendation notice when `web-search` is combined with
  `vfs` or `github-workspace` on default link policy), a host-rendered link destination preview
  pill at the bottom-left of the stage on anchor hover/focus (`scope:link-preview`), and an
  external-link confirmation dialog displaying parsed origin/host separately from path/query,
  confirmation reason, outside-allowlist status, and long/query URL warnings.
- Apps targeting an unsupported `meta.api`, pending a forward `dataVersion` migration (`code > data`),
  or behind live VFS data (`code < data`, such as after Undo across a schema bump) pause in a
  read-only safe state with a clear banner offering Dry run, Migrate & apply, Migrate with agent
  on a copy, paired checkpoint Restore (with explicit confirmation of lost newer writes), or
  Ask agent to upgrade/fix (opening Edit mode and pre-filling the chat composer when card chat is on).
- `Escape` stays reserved for the app's own dialogs and menus and never leaves Edit mode.

Test through real Electron with synthetic apps and scripted chat, covering creation, Edit/Use
switching, promotion from Canvas, channel-nonce filtering, capability grants/denials/logging,
links and `#hash` scrolling, Option A confirmation, floating windows, VFS persistence/watch/blob
URLs/agent tools, GitHub workspace config/live watch/details/revocation/agent tools, SDK API v1
compatibility, deterministic copy-migrate-smoke-swap migrations, VFS-only migration isolation,
failure preservation, paired checkpoint rollback, AI-assisted staging copy migrations, preview
isolation, and Trashcan cascade.
