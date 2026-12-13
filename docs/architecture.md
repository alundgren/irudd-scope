# Architecture

Scope stores artifacts from coding agents and displays them in a macOS or Windows 11 x64 desktop
workspace. The desktop owns the library. Direct publication requires an awake
computer running Scope. Paired hubs temporarily store CLI publications before
attempting delivery while the desktop is connected.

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

Speech generation lives in `apps/desktop/src/voice/`. Desktop main submits
OpenRouter requests using the shared credential store, persists request receipts
and audio in `desktop.db`, and serves short authenticated submission, status,
cancellation, billing-refresh, and download requests through the library HTTP
server. `packages/protocol/src/voice.ts` owns the public contracts; the CLI owns
explicit audio and receipt exports. The hub forwards the same routes without
provider calls or speech storage. Speech results are independent of tabs.

## Folder tabs

A Folder tab shows an agent's working folder, on this computer or on a paired
remote, as a live tree. Only agent commands open one; Scope has no button,
menu item, or drop target for it. Files stay on the machine that has them.

```mermaid
flowchart LR
    LocalCLI[CLI on this computer] -->|/v1/folders/open, find, select, watch| Desktop[desktop main]
    RemoteCLI[CLI on a remote] -->|/v1/folders/open, find, select, watch| Hub[apps/hub]
    Hub -->|canonical path, relayed command| Desktop
    Desktop -->|GET /v1/relay/folders/*| Hub
    Desktop --> LocalFiles[packages/folder on this computer]
    Hub --> RemoteFiles[packages/folder on the remote]
    Desktop --> Record[scope.db: tab record and folder_tabs key]
```

`packages/folder` owns all file system work for both machines: the canonical
path, per-directory listings, `.gitignore` rules, containment, byte-range reads,
change feeds, content and file name search, and `writeFolderFile`, which writes
through a staged file and is Scope's only write to a shared folder. It copies
dropped files in and saves text edited in a Folder tab. Each edit save is a
versioned folder operation whose expected version is the one the editor read
before the text, so a file changed since then is never replaced. Unsaved text
stays in the renderer's open editor; Scope stores no copy.
Desktop main uses it for local folders; the hub uses it for remote folders.
`packages/protocol/src/folder.ts` defines the routes and wire contracts and
imports no file system code.

Versioned folder operations use `FolderSource.operations` and shared contracts
in `packages/protocol/src/folder-operation.ts`. `packages/folder` owns the
contained write, payload and version checks, host write queue, and journal
execution. It accepts persistence callbacks without importing SQLite. The
local `DesktopStore` and remote `HubState` retain the journal in their own
existing database. Hub operation routes authenticate the desktop and bind
caller identity there. Legacy folder writes share the host queue.

A Folder tab's identity is its machine and canonical path. The machine is
`local` or the desktop's remote ID and always comes from the connection that
delivered the command; Scope ignores any machine named in the body. When the
desktop forwards a relayed folder command to its own listener, it adds a
`Scope-Relay-Origin` header with a secret that exists only in that process. The
canonical path comes from `canonicalFolder`, run on the machine that has the
files: desktop main resolves local paths and a hub resolves its own before
relaying. A canonical path with a `.git` part in any letter case, including
through a link, fails with `not-found` "Scope does not show .git." and opens no
tab; desktop main also refuses such a path from a hub. `canonicalFolder` also
compares the folder and each folder above it with its parent's `.git` by device
and inode, so another name for `.git`, such as a Windows short name, is refused
too; inode 0, which some network drives report for everything, counts as unknown. `scope.db` enforces one tab per key in the `folder_tabs` table inside
the same transaction that creates, restores, unhides, or renames the tab.

The Folder plugin is an ordinary tab type: temporary by default, bookmarkable,
and trashable. Opening a folder whose tab is trashed or hidden restores or
unhides that same tab at the end of the strip. Main sends the change to the
renderer as `scope:folder-tab-opened`. The renderer merges the title and folder
into its copy and keeps its own expanded folders and selection. Brand-new tabs
select themselves only when no tab is selected; restored and unhidden tabs
never change selection. A per-tab `revision` in the Folder tab state counts
main-side changes, and `scope.db` ignores renderer saves with an older revision.
Folder tabs are unread through a tab ID set in renderer memory until selected.

`folder find` reports whether a folder's tab is in the strip; a tab in Trashcan
or closed to the drawer is not open. `folder select` checks the file on the
machine that has it, then opens the tab like `folder open` and, in the same
transaction, sets the selected file and the lines passed with `--lines` (or
clears them), adds every folder down to it to the expanded list, and bumps
`revision`. `scope:folder-tab-opened` carries the selected file and lines so the
renderer replaces its selection and expands those folders while keeping its
other expanded folders. Choosing another file in the tab clears the lines.

`folder watch` is a long NDJSON response with a heartbeat every 10 seconds.
Desktop main ends it with `closed` at the moment the tab leaves the strip:
trashing and deletion reach the plugin through the lifecycle. Closing a
bookmarked tab to the drawer, and reopening it, are their own lifecycle
operation (`scope:set-tab-hidden`), queued in order with agent commands. It
changes only the stored tab's visibility, so a renderer save that `scope.db`
ignores as older cannot undo the close, and it tells the plugin before the
renderer's request resolves. The watch ends even if the tab is reopened right
after. A hub relays a watch like other
requests but keeps it in its own count of at most 16, apart from the 16
publication slots, and reserves the slot before resolving the path, so
concurrent watches cannot exceed it. If the desktop does not start answering
within 20 seconds, the hub fails the watch and cancels it on the relay. The
desktop's relay keeps its own watch count, so idle watches never block
publishing, and it answers busy instead of dropping the relay. The desktop
uploads the watch response to the hub with `node:http`, because fetch gives up
on a request body that is still streaming after 300 seconds.

The plugin's main handlers read the folder through one source contract. Local
sources call `packages/folder`. Remote sources use `Remotes.request`, a
session-bound streaming request to the hub's file routes with raw bodies, caller
cancellation, a deadline per operation, an idle limit, and cleanup when the
relay session ends. It does not use the 32 MiB publication path. The hub's
change feed writes a heartbeat every 10 seconds, under its 30-second socket
timeout. macOS and Windows watch a folder recursively; Linux watches each
directory that is not ignored and polls every few seconds when it runs out of
watches. `.git` and ignored folders are never watched, except that Linux watches
`.git` and `.git/info` only to notice `.git/info/exclude` changing. A change to a
`.gitignore` or to `.git/info/exclude`, or `.git` itself appearing, moving, or being
replaced, adds its directory (`""` for exclude and `.git`) to the batch's
`ignoreRulesChanged`; readers reload every listing at or below it, and
Linux adds and removes directory watches below it to match the new rules. A folder
created, removed, or moved in or out brings ignore files that have no events of
their own, so the watcher also reads the rules at and below it again; readers
already reload such a folder. Scope
reads an ignore file only when it and every folder above it inside the root are
real, not links, as Git does, and skips one that is a FIFO without waiting. A
case-insensitive volume resolves `.gitignore` to a file stored as `.GITIGNORE`, so
a real path that differs only in letter case is accepted when `lstat` finds no
link on any part of the path; the platform alone does not say how a volume treats
case. On macOS and Windows, changes to `.GITIGNORE` or `.git/info/EXCLUDE` count
as ignore-rule changes too, which on a case-sensitive volume only means one extra
reload.

The filter uses a path list that desktop main keeps in memory for each watched
tab. A background walk builds it, locally with `packages/folder` and remotely by
listing directories through the hub, four at a time. Change feed events keep it
current. A created directory is walked, because its files may have no events of
their own, and changed ignore rules or an overflow rebuild the list. Above
200,000 paths, or when a remote directory has more entries than one listing
returns, the list is dropped and each filter text becomes a `names` search on the
folder's machine; changes then ask an open filter again about once a second. Content search always runs on the folder's machine with
`searchFolder`, one search per tab; a new query or Cancel aborts the previous
one, and the hub stops reading files when its response closes. Search enters a
directory and reads a file only through handles checked to be inside the
folder, never follows a final symlink, and skips FIFOs and other special files
without waiting on them. Neither the path
list nor search results are stored. Previews read byte ranges through the same
source and show them with the published-file viewers in
`renderer/file-views.tsx`, which take bytes, a kind, a media type, and a title.
Folder HTML previews run with the same trust as published HTML.

The tree keeps each expanded folder's listing in renderer memory and reads the
parents of changed paths again, and the folders of dropped files as soon as the
drop finishes. A deleted, created, or renamed path drops the
listings at or below it and any listing answer still on its way. Open folders
there stay shown and are read again, because a replaced folder's files may have
no events of their own. A changed `.gitignore` reads every listing below its folder
again. A full reload after an overflow or a Show ignored files change drops the
listings of collapsed folders, which are read again when opened.

The desktop advertises folder support with `Scope-Relay-Capabilities: folders`
when it opens the relay. A hub forwards folder commands only to a desktop that
advertised it, because an older desktop drops the whole relay on an unknown
request. Folder commands are never queued. An older hub answers 404 and the CLI
asks for an update on that machine. Only the desktop connection credential can
use the hub's `/v1/relay/folders/` routes; the hub's publishing token cannot.

Reads and listings go through handles checked to be inside the folder. Files are
opened without waiting, so a FIFO fails at once with `not-a-directory` instead of
holding a file system thread. A link that resolves into `.git` is listed as
leading outside, without a size. The hub answers unexpected errors, such as
`EACCES` or `EMFILE`, with 500 `failed`; the tab asks for an update only for a 404
without a folder code or a 501 `unsupported`. Linux checks
the kernel path of the opened handle. macOS and Windows compare the handle with a
fresh walk from the root, which is a series of checks rather than one atomic one, so
a folder swapped for a link and back between two checks could pass. Change feeds have
their own per-remote budget of 64, separate from the 32 streamed listings, reads, and
writes; desktop main queues listings and reads 8 at a time per machine.

Dropping files on the tree copies them in; it is the only time Scope writes to a
shared folder. The preload turns dropped `File` objects into paths with
`webUtils.getPathForFile` and sends them straight to main, so a page can pass
dropped files but never a path of its choice. Main lists the dropped files and the
files and empty folders inside dropped folders (skipping links, special files, and
`.git`), records each file's and folder's device and inode, reads a dropped folder
only through a handle opened without following links that still matches them, reads each target folder to find
names that exist, and returns a plan. Each item has its own ID, so two dropped files
with the same name are asked about separately. Nothing is written until the
renderer answers Replace, Keep both, or Cancel for each existing name. Main then
streams one file at a time to the folder source, reading only a file whose path still
leads to the recorded device and inode (edits to that file are copied): locally to `writeFolderFile`, remotely as the raw body of
`PUT /v1/relay/folders/write`, sent with `node:http` because fetch gives up on a
response that waits more than 300 seconds for a long upload.

`writeFolderFile` opens each folder on the way as a child of the one before,
without following links, and creates a missing one only inside an opened folder
that is checked to be inside the root before and after. The bytes go to a staged
`.scope-partial-*` file at the top of the folder (in the destination itself when
that is on another file system). The commit checks that the copy was not
cancelled and that the destination is still inside the root, then renames the
staged file into the opened destination, or without Replace hard-links it, which
fails if the name appeared during the copy; the renderer then asks again. A file
system without hard links fails clearly instead of checking and renaming. After the
commit the destination is checked again, and a file committed into a folder that
moved out meanwhile is removed. Every step names the opened folder itself rather
than its path. On Linux the calling process does this through `/proc/self/fd/N`.
Node has no directory-relative calls on macOS and Windows, and a process's working
directory is shared by all its threads, including file work other code already
queued, so Electron main and the hub never change theirs. There writes run in the
folder writer process (`folder-writer.mjs` beside each app's bundle, started with
`fork` on first use, idle-unreferenced, restarted after an exit). The app streams
the bytes to it over IPC, at most 16 chunks ahead; it runs each step synchronously
with its own working directory set to the folder and checked to be the opened one,
and uses only absolute paths and descriptors otherwise. Cancelling, or the app
disconnecting, aborts its writes and removes what they staged. "Inside the root"
means that each parent reached through `..` is the folder opened on the way down.
Windows resolves relative names from the directory's path, so there only those
checks keep writes inside. Windows also reaches an entry through aliases, so
writes there refuse names that end in a dot or space or contain `:`, and a name
like `GIT~1` when it is the short name of an entry with a different name (a file
really named `notes~1.txt` is fine), and every platform refuses to open a folder on the
way whose device and inode are those of the root's `.git`. A cancelled,
failed, or disconnected copy, including a hub request that closes after its body
arrived, removes the staged file and commits nothing. Listings, walks, search, and
change feeds hide staged names and `.git` in any letter case. When a drop finishes,
main sends one `dropped` line listing the written paths to every `folder watch` on
the tab.

Save to computer opens the native save dialog in Downloads, streams the file from
the folder source into a `.scope-partial-*` file beside the chosen name, and
renames it only when every byte arrived. Remote saves read
`GET /v1/relay/folders/read` without an end. Saves and drops report progress to
the tab, can be cancelled, and stop when the tab closes.

## Structured plans

A named `plan` artifact stores one versioned JSON document in existing SQLite
artifact bytes. The document contains the proposal (authored overview HTML, goals,
visuals, checks and work items) and progress: the IDs of done items and evidence
recorded against checks. `packages/protocol/src/plan.ts` owns schemas, reference and
dependency validation, check fingerprints, progress settling, the item list, next-item
selection and the selected-item packet. The library validates uploaded bytes inside
the publication transaction and stores the settled document: progress for removed
items and checks is dropped, and an item whose outcome or owned checks changed is no
longer done. A hub-queued publish cannot see the stored plan, so settling happens there.

`plugins/plan` renders Overview and Work items. Overview receives validated proposal
data before authored scripts run; progress is not part of it, so recording progress
does not reload the document. Work items is a table of done state, title, outcome
and dependencies whose rows expand to the item's text and per-check evidence state.
Its copy buttons copy short instructions naming CLI commands. Reading state persists
with the workspace in SQLite. Native controls use Scope tokens; authored content
keeps its presentation.

The CLI assembles JSON and HTML and uses ordinary artifact reads and revision-checked
publication. Progress commands read the current document, change only their target and
publish against the revision they read. The paired hub can queue opted-in plan
publication through the artifact protocol. Reads and progress commands need the
desktop online. Scope neither orchestrates agents nor infers agreement or verification.

Legacy HTML plans convert to ordinary HTML artifacts and file tabs, preserving
bytes and lifecycle state. Late legacy publication follows the same conversion;
HTML cannot replace an existing structured plan.

## Pull request inboxes

A pull request inbox is a named `pull-requests` HTML artifact bound to one
GitHub repository. Its tab is always permanent with a fixed type: normal closing
hides it to the drawer, while explicit Trashcan actions move it to the 7-day
Trashcan, cancel active sync, and delete the inbox and its local data when
emptied or expired. CLI/API deletion removes the inbox immediately. `packages/protocol/src/pull-requests.ts` owns its
validated commands and snapshots. `library/pull-request-store.ts` owns the
repository binding, current open PR facts, local notes and snoozes, review
baselines, current agent assessments, and inbox-owned JSON app state in `scope.db`. These records belong
to the tab UUID. Publishing another HTML revision preserves them.

`plugins/pull-requests/gh-process.ts` runs the installed `gh` executable without
a shell, using the desktop user's existing login. `gh.ts` reads GitHub facts
and on-demand details. `sync.ts` owns one adaptive polling scheduler and shares
repository reads across inboxes using the same desktop account. It cancels work
on suspension, tab removal, and shutdown. A complete inventory commits
in one transaction and removes PRs no longer open. Failed or incomplete reads
preserve the previous inventory. Local and agent records have separate version
checks and do not get replaced by GitHub facts.

First load commits a complete lightweight inventory before enriching checks,
mergeability, and conversations in bounded batches. Checks, mergeability, and conversations are Unknown and sync remains
in progress until enrichment finishes. An enrichment failure retains that valid
base list. Once a base inventory has been committed, retries and later refreshes
read and commit enriched facts together, preserving cached facts on failure.
This remains true after restart; an incomplete membership read never replaces the list.

`plugins/pull-requests/view.tsx` hosts trusted authored HTML and injects
`window.scope.pullRequests` before its scripts run. The HTML receives immutable
arrays and issues validated operations through the host, rather than accessing
SQLite or credentials. The host subscribes before its first snapshot read and
reloads durable state after invalidation or reconnect. Refreshing PR state
preserves the iframe; publishing a new HTML revision replaces it after pending
local edits finish saving. Transient notices carry no replay history.

`plugins/pull-requests/frame-host.ts` owns the inbox's authored frames and
floating content windows. `scope.windows.open` accepts HTML and JSON context;
the host injects the same Scope SDK into each window before its scripts run.
The host broadcasts current snapshots and matching detail refreshes to all
subscribed frames. A tab-scoped transient message channel lets project HTML
coordinate its own interactions. Window content, layout, and selection belong
to the project. Scope renders window controls and validates operations.
Frames have separate identities and link registrations. Closing releases their
read requests and subscriptions, and returns focus to a surviving opener.
`scope.pullRequests.state` reads and writes one versioned JSON object owned by
the inbox. Validated set, patch, and delete commands commit through the existing
store transaction and emit committed state on the inbox event stream. The host
delivers these events only to that inbox's HTML frames; desktop controls do not
interpret the state. State versions are independent of PR and HTML versions.
All affected frames flush local edits before an HTML replacement or quit.
Workspace flush callbacks receive a save or close purpose. Retention checks and
Send flush edits while allowing authored windows to open; quit, tab removal,
and HTML replacement prevent new windows in the affected inbox until saving finishes.

Explicit `details` commands load bounded batches of PR IDs into the same
temporary main-process detail cache used by individual reads. Each result
identifies its captured head and base commits or reports its own failure.
The batch has a time and reply-byte budget; successful results survive a
partial failure. Request ownership is separate from live detail subscriptions,
so changing a watched PR does not cancel selected preloads. Cache retention is
bounded; account changes and lifecycle cancellation release pending work.
No detail bytes or floating-window state are persisted.

Configured inboxes refresh automatically while Scope is running and awake.
Selection, wake, and reconnect request coalesced fresh reads; Sync remains a
fallback. Foreground, background, and inspected-PR reads use different target
intervals, lengthened to fit observed GitHub cost and remaining quota. The
500-point hourly account target controls admission of new automatic jobs;
admitted jobs finish. Manual Sync and detail reads bypass that routine wait,
while every request respects actual quota reserve and throttling. Main owns
the timers; renderer interests identify the visible inbox and every subscribed PR.
An inspected PR's reviews refresh without downloading its captured diff again.
Agents publish inbox HTML with named JavaScript views. GitHub access is
read-only. Review submission and merges remain on GitHub. Authenticated HTTP
commands work without the tab being mounted. Paired hubs forward them and keep
no PR state.

## GitHub workspaces

A GitHub workspace is an always-permanent, fixed-type named `github-workspace` HTML
artifact bound to one GitHub repository and zero or one single-repository GitHub
Project v2 board. Normal closing hides it to the drawer; explicit Trashcan actions
move it to the 7-day Trashcan, cancel active sync, and cascade deletion through its
backing tables when emptied or expired.
`packages/protocol/src/github-workspace.ts` owns its validated commands, snapshots,
and state contracts. `library/github-workspace-store.ts` owns the repository and
optional board binding, milestones, issues (with parent/sub-issue and blocking
dependency relations), pull requests (including recently closed and merged PRs),
board field definitions and items, local transition diffs, per-node notes,
snoozes, review baselines, agent assessments, and versioned app and per-node
JSON state in `scope.db`.

`capabilities/github-workspace/transport.ts` defines a `GitHubTransport` interface with a
`GhCliTransport` implementation running the desktop user's `gh` login without a
shell. `capabilities/github-workspace/gh.ts`, `capabilities/github-workspace/sync.ts`, and
`capabilities/github-workspace/runtime.ts` run one shared adaptive read-only scheduler per
`(account, owner/name, board?)` under a 500-point hourly self-budget and a 10% remaining
quota reserve across both standalone `github-workspace` artifact tabs and `app` tabs with
the `github-workspace` capability enabled. Each fast cycle reads open PRs (and checks
disappeared PRs for merged vs. closed state), incremental issue deltas and milestones, and a
`ProjectV2.updatedAt` watermark to skip board paging when unchanged. A periodic open-issue
slim sweep detects relation changes (`parent`, `milestone`, `subIssuesSummary`,
`issueDependenciesSummary`) that do not bump `Issue.updatedAt`, hydrating only changed nodes
via `nodes(ids)`. Reading a Project v2 board requires the `read:project` scope; missing
scope degrades to repo-only sync and reports `sync.boardError`. Retained local history keeps
all open items, non-archived board items, closed sub-issues of active parents, and items
closed or merged within 30 days.

`plugins/github-workspace/view.tsx` and `plugins/github-workspace/frame-host.ts` host trusted
authored HTML and floating windows with `window.scope.githubWorkspace` and
`window.scope.windows`. `POST /v1/github-workspace` serves authenticated CLI and hub
commands; paired hubs forward the route without storing workspace state.

Standalone `app` tabs can opt into the `github-workspace` capability (`defaultOn: false`,
`requires: ["external-links", "vfs"]`). The person configures the repository (`owner/name`)
and optional Project v2 board in the app's Capabilities popover (stored in main-owned
`app_capabilities.config` and mirrored into `github_workspace_state` by tab UUID; app scripts
cannot modify the binding). Sandboxed app frames read live read-only facts (`snapshot`,
`watch`, `sync`, `prDetail`, `loadPrDetails`, `issueDetail`) through `@scope/app`'s
`githubWorkspace` client and keep app-owned notes, snoozes, or triage state in `vfs`.
Offscreen and Canvas preview runs return a deterministic fixture (`preview: true`,
`sync.state: "preview"`) and never spawn `gh`. Built-in card chat on an `app` tab with
`github-workspace` granted receives bounded read-only `github_snapshot`, `github_pr_detail`,
and `github_issue_detail` tools (`capabilities/github-workspace/agent-tools.ts`, capped at
64 KiB) that re-check the grant dynamically on every call and log to `app_capability_log`.

## Agent retrospectives

A retro is a permanent named `retro` HTML artifact. The operator starts an
ordinary coding session and asks its agent to review earlier sessions. Scope
never launches that agent. The agent discovers native Claude and Codex history
locally or with its existing SSH access, using the public `irudd-scope-retro`
skill and native collection helper maintained in this repository. The desktop
accepts normalized inventories and findings; it does not archive native
transcripts. The Agent sessions tab reads this computer's T3 Code history and
harness logs on demand, read-only, and keeps nothing.

`packages/protocol/src/retro.ts` owns public configuration, report, command,
tracking, history and event contracts. `library/retro-store.ts` owns review
records and bounded authored state in `scope.db`. The desktop derives
retrospective sources from its own machine and paired remotes. Machine identities and connection endpoints are included in the public
configuration so an agent running elsewhere can identify the intended hosts.
Per-machine, repository and optional memory preferences are in `desktop.db`.
Hubs forward live retro commands and retain no retro tracking or native history.

`plugins/retro` injects `window.scope.retros` before authored scripts. The HTML
can record decisions, comments and investigation requests, update its own JSON
state, and open completed reports. It has no finish, file, SSH, Git or model
execution method. Accepting a proposal records a decision; the existing agent
applies approved corrections through its normal tools and records the outcome.
The CLI listener sends requests to that existing coding session. Copy agent
request supports manual delivery.

Finish is an agent command following the operator's conversational instruction.
It freezes the report and commits source/runtime initialization and successfully
reviewed native session IDs in one `scope.db` transaction. Initialization is
explicit even when discovery found no eligible sessions. Start now uses the
saved discovery cutoff. From date uses the agreed historical initialization
cutoff while preserving the actual discovery timestamp as the evidence bound.
Both cutoffs remain fixed and select whole sessions by their native start time.
Interrupted retros and unavailable sources leave
reviewed-session markers and initialization unchanged. Publishing a report
records its retro-agent exclusion immediately, so even interrupted retro
conversations stay excluded from later discovery. A resumed audited session stays skipped; explicit manual
review remains possible.

Completed history points to the retained tab's final report. Normal closing
keeps permanent reports. Explicit deletion removes the report and history
entry, while independent audit and initialization records remain. Finished
reports reject later domain, authored-state and ordinary HTML publication
writes. The workflow has no session monitoring service or resumable job state.

## Personal memory

Librarian is the desktop view of a local irudd-okf bundle. The file engine owns
bundle formats, immutable revisions, accepted recall, eligibility, classification,
source checks, deletion and restoration. Scope calls the installed CLI with
structured JSON. It never starts an OKF browser server.

`packages/protocol/src/librarian.ts` defines agent commands and the shared
presentation. `apps/desktop/src/librarian.ts` owns dreaming runs, session
capabilities, queues, human decision recording and selection.
`apps/desktop/src/librarian-reads.ts` builds the read-only Browse, Connections,
Stages and Activity projections from irudd-okf reads. `desktop.db` stores
the run document and idempotency receipts. The renderer's named IPC is the only
Scope path for human acceptance or rejection. The authenticated agent endpoint
can present, propose and select with an active run capability. Runs allow a
fixed list of routine categories unless the agent passes the person's narrower
list. irudd-okf's human-required flag still decides which changes reach the
person. Its read returns
the same projected page and selected raw content that the UI displays.
Capabilities remain in process memory and expire on restart. Resume requires an
explicit user request and a fresh session attachment. Scope never calls a model,
launches an agent, or finishes a run on a schedule.

The memory plugin keeps browsing and reading, connections, stages, recorded
activity, machine status, one human decision, and completed-change inspection
in separate views. Full queues stay in SQLite; projected responses include only
the selected full proposal or recorded change, at most ten completed summaries,
and bounded pages of summaries. History scans read at most the 1000 newest
recorded changes. Machine status comes from the memory service, not irudd-okf. Old tab states migrate with their original document and
read-only draft retained. Reminder due and dismissal dates share the persistent
Librarian document. Renderer checks announce a due reminder while the app is
running and never invoke the file engine or an agent.

`apps/desktop/src/memory.ts` resolves the selected local folder or optional
synced clone. `packages/memory-sync` serializes CLI file operations with any
configured Git sync. Local folders require neither Git nor a remote. Only
repository sync configuration goes to paired hubs; desktop-local paths do not.
Repository sync and daily upgrades retain their own opt-in timers. There is no
periodic installation or curation check for a local library.

Opted-in sync commits changed Markdown and portable OKF manifests and review
history, fetches, rebases and pushes only when the clone is ahead. Runtime locks
and journals remain local. Git authenticates with the machine's own gh login.
Conflicts become pull requests on `memory-conflict/HOST-TIME`; Scope never merges
them. Git changes and CLI operations share a queue and the OKF writer lock.
Turning Git sync off preserves local reading and the existing bundle.

CLI request files are private temporary files removed after each operation.
Scope verifies bundle identity and format before mutations; version mismatch
reports migration instructions without changing an existing bundle.

## Harnesses

Harnesses reports the coding agent tools installed for the account on this
computer: Codex, Claude Code, Cursor and Grok Build, plus the shared skill
folder `~/.agents/skills`. It reads each harness's own default folders under
the home folder (`%USERPROFILE%` on Windows) and never writes, moves or deletes
anything there.

`packages/harnesses` owns detection and scanning and depends only on
`@irudd-scope/protocol`. Each harness lists skills, agents and MCP servers from
its own folders (location `own`) and the folders it ships with (`bundled`).
Scope makes no claim about which harness loads another harness's folders or the
shared folder. The scanner uses `lstat` and never follows a symbolic link. Every
folder between home and a file it reads or lists must be a real directory, so a
linked `~/.codex/skills` or `~/.grok/bundled` is not listed. A linked skill or
agent is listed by its link name with `linked: true`, a linked instruction file
is reported with `linked: true` and no size or hash, and a linked
`~/.agents/skills` is reported as linked with nothing listed. Targets are never
read. It reads sign-in presence and only non-secret fields, MCP server
names and transports, and fingerprints of global instruction files. It never
reads session or chat contents, and it never returns tokens, keys, MCP
commands, URLs, headers or environment values, or account emails and names.
Parse errors are swallowed because their messages quote the file.

Versions come from install link targets read with `readlink`. Cursor's Windows
installer copies its launchers into `%LOCALAPPDATA%\cursor-agent` instead of
linking them, so without a link Cursor's version is the newest folder name in its
own install folder, `~/AppData/Local/cursor-agent/versions` on Windows or
`~/.local/share/cursor-agent/versions` elsewhere. The installer's `.new` and
`.previous` update folders are skipped and nothing inside a version folder is
read. When neither names a version, the scanner runs the binary found on PATH once with `--version` and a
five-second limit. A timeout or quitting Scope stops it: on macOS and Linux
the binary runs in its own process group, which is stopped with anything it
started; on Windows only the binary itself is stopped. On Windows only
`NAME.exe` runs; a `.cmd`
launcher needs a shell, so its version is null. Update-check caches are never
read. `apps/desktop/src/harnesses.ts`
passes PATH with the folders a macOS GUI launch omits and `~/.local/bin`.

`apps/desktop/src/harnesses.ts` scans at startup and on `harnesses scan`; there
is no periodic scan. A scan answers once every fact except folder sizes is
known. Sizes are counted afterwards in the background and the result reports
`size: {state: "pending"}` until they finish. A scan interrupted by quitting is
neither kept nor saved. The scanner validates every scan
before the desktop uses it. Lists keep at most 1,000 skills or agents and 500
MCP servers per harness, and a scan's JSON at most 256 KiB; the longest lists
are shortened first and their reports say `truncated: true`. Concurrent scan requests share
one scan, a new scan cancels a running count, and quitting cancels it.
`apps/desktop/src/harness-scans.ts` keeps the latest scan per machine in the
`harness_scans` table of `desktop.db`. `packages/protocol/src/harnesses.ts`
owns the scan document, the CLI guide and the routes; the CLI reaches them
through the loopback artifact API with the publishing token. This version reads
only `--machine local`; hubs do not forward harness routes.

`packages/harnesses/src/file.ts` reads the text of one allowed file for both the
CLI and the tab. Allowed files are the global instruction files and the
`SKILL.md` inside each own, non-linked skill folder, including the shared
`~/.agents/skills`, as listed by the latest scan. It refuses before opening a
file: paths not on that list, which covers auth, config and session files and
bundled skills; paths with `..`, `~` or backslashes; absolute paths; linked files
and files below a linked folder. It opens without following a last link. That
flag covers only the last name and does not exist on Windows, so a folder swapped
for a link while the file opens would be followed. After opening, it walks the
folders again, checks that the file at the path has the opened file's device
and inode, and walks the folders once more. It refuses the read when any folder
or the file is not the one it saw before opening. This makes a swap during the
read much harder but does not rule it out: code already running as the person
that swaps a folder back and forth at the right moments can still get a file
with an allowed name, such as `SKILL.md`, `AGENTS.md` or `CLAUDE.md`, read from
outside the harness folder. It refuses a file with more than
one hard link, because another name for it could be an auth file, and files
over 256 KiB, all without reading them. Text that is not valid UTF-8 is not
returned. `HarnessesService.file` passes the latest scan and home folder to it; the
text goes only to the caller and is never saved or logged.

The built-in Harnesses tab lives in `apps/desktop/src/plugins/harnesses/`. Its
main entry registers named IPC operations on the desktop's `HarnessesService`:
`scope:harnesses` returns the latest scans with whether a scan runs and a fixed
error message, `scope:scan-harnesses` starts a scan, `scope:copy-harnesses-request`
copies the agent request, `scope:copy-harness-json` copies one harness's or
the shared folder's report from the latest scan, `scope:harness-file` returns
one allowed file's text, and `scope:copy-harness-file` reads it again and copies
it. The service reports each
started, finished or failed scan and each finished size count, and main sends
that state as `scope:harnesses-changed`. A failed count is only logged
and leaves the saved sizes pending until the next scan, because the tab shows no sizes.
A failed save keeps the new scan shown. The view subscribes before it reads,
so a tab opened during or after the startup scan shows the current state. The
tab shows only skills and instruction files from each scan. `overview.tsx` draws
the table with a Skills and an Instructions column per machine; `skills.tsx`
compares own skill names with this computer's column and `instructions.tsx`
names instruction files and compares their fingerprints without showing them.
`reader.tsx` replaces the overview with the full-tab reader for one harness or
the shared folder, and `file-text.tsx` reads the chosen file through
`scope:harness-file` and splits a `SKILL.md`'s YAML frontmatter into its title
and description. The file renders through the shared `renderer/markdown.tsx`
component, which the memory plugin also uses: no raw HTML, and links and images
as plain text. The reader passes its own heading components so Markdown
headings start at `h4` below the file's `h3` title. Other facts stay in the scan, the CLI and Copy as JSON.

## Agent sessions

The Agent sessions tab shows this computer's T3 Code threads from the last 1, 3
or 7 days, with their child threads, messages, tokens, list-price cost and tool
calls. It reports facts; the person asks an agent when they suspect a problem.
Scope keeps none of it: each open, Reload or time span change reads again.

`packages/sessions` owns the reading. `readSessionsInProcess` starts the
bundled `sessions-reader.mjs` with `ELECTRON_RUN_AS_NODE`, because `node:sqlite`
reads block and T3's database can be several gigabytes. The process opens
`~/.t3/userdata/statev2.sqlite` read-only, prices tokens with T3's own
`usage-model-rates.json`, and reads the Claude Code logs under
`~/.claude/projects` and Codex logs under `~/.codex/sessions` that belong to
those threads and changed in the time span. It replies once and exits; a newer
read stops an older one. T3 records no tokens for Claude Code's own subagents,
and no tool calls for some of them, so their logs supply those. A log's tool
calls are used only when T3 has none for that thread.

Each tool call keeps its input and output as text with secret-looking values
hidden; text longer than 4 KB keeps its first and last 2 KB. Each thread keeps
the first message from the person and the agent's last reply for search.
`packages/sessions/src/groups.ts` groups shell calls by the program that ran,
read through wrapper shells, and failed calls by a cause read from their output
or, for a chained command, from its last step. Both keep an "other" group that
the tab always shows. The tab imports these rules; they have no Node imports.

`apps/desktop/src/plugins/sessions/` owns the tab and its one IPC operation,
`scope:sessions-read`. Machine, project and time span filter the reply in the
renderer. The tab reads only this computer; paired remotes are not read.

## Names and ownership

Use the same names in code, documentation, diagrams, issues, and reviews.
Folders name the work they own. Names in saved records, commands, and wire
formats are compatibility contracts.

| Name             | Meaning                                                                                                            | Owner                                                                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Artifact         | Latest published metadata and content for one stable ID.                                                           | `packages/protocol/src/index.ts` defines the contract; `apps/desktop/src/library/` stores and serves it.                                                                                                 |
| Revision         | Increasing integer for an artifact; writers supply the revision they read.                                         | Artifact protocol and desktop artifact store.                                                                                                                                                            |
| Tab name         | Optional second unique key, preserved across revisions and sessions.                                               | Artifact protocol; desktop artifact store enforces uniqueness.                                                                                                                                           |
| Blob             | Immutable bytes identified by SHA-256, stored in SQLite.                                                           | `apps/desktop/src/library/store.ts`.                                                                                                                                                                     |
| Source           | Optional publication provenance, such as host, repository, or agent. Unknown values stay absent.                   | Protocol contract; `packages/cli` collects available values.                                                                                                                                             |
| Artifact library | Published artifact metadata and the desktop's connection status.                                                   | `apps/desktop/src/library/library.ts`; `library/use-library.ts` tracks unread updates.                                                                                                                   |
| Workspace        | Active, queued, and trashed tab records, retention timestamps, groups, and selection.                              | `apps/desktop/src/workspace/contract.ts` defines the contract; `workspace/use-workspace.ts` manages tabs.                                                                                                |
| Settings         | Provider configuration, credential presence, and the card chat program and model.                                  | `apps/desktop/src/settings.ts` defines the contract; `desktop-store.ts` stores preferences.                                                                                                              |
| Sketchpad        | The built-in Excalidraw canvas the person uses; agents have no access to it.                                       | `apps/desktop/src/plugins/sketchpad/view.tsx` owns editing.                                                                                                                                              |
| Sketchpad draft  | Local Excalidraw serialization and view position, stored only while the canvas is not empty.                       | `apps/desktop/src/plugins/sketchpad/contract.ts`; `library/store.ts` stores drafts.                                                                                                                      |
| Canvas           | A tab holding a board of cards; the person adds, arranges and opens them.                                          | `apps/desktop/src/plugins/canvas/` shows it; `library/canvas-store.ts` stores it in `scope.db`.                                                                                                          |
| App tab          | A standalone permanent app backed by one prototype card, with Use and Edit modes.                                  | `apps/desktop/src/plugins/app/` shows it; `library/app-tab-store.ts` and `canvas-store.ts` store it.                                                                                                     |
| App capabilities | Main-owned per-app permission grants, activity log, `@scope/app` bridge, links, floating windows, and per-app VFS. | `apps/desktop/src/capabilities/` owns registry, enforcement, and VFS contracts/tools; `library/app-capability-store.ts` and `library/app-vfs-store.ts` store grants, logs, and VFS tables in `scope.db`. |
| Card             | One diagram or prototype on a canvas, with a type such as boxes, a frame on the board and content.                 | `plugins/canvas/cards/` defines card types; `canvas-records/contract.ts` defines frames and changes.                                                                                                     |
| Card editor      | The full-tab editor for one card's content; the board shows the card's read-only picture instead.                  | `plugins/canvas/cards/views.ts` lists each type's editor and picture; `card-editor.tsx` hosts them.                                                                                                      |
| Card chat        | The optional chat beside a card or app editor, in its own web view; off until Settings turns it on.                | `plugins/canvas/chat/` owns its page, preload and main handlers; `card-chat/` shares its slot and state.                                                                                                 |
| Canvas change    | One gesture's `put`, `set` and `del` ops against the board or one card, from the version read.                     | `canvas-records/changes.ts` applies and undoes them; main is the only writer.                                                                                                                            |
| Publishing token | Bearer credential for the artifact HTTP API. Distinct from a provider API key.                                     | Desktop discovery file; CLI and optional hub use it.                                                                                                                                                     |
| Folder tab       | A live tree of one folder on one machine, keyed by machine ID and canonical path.                                  | `packages/folder` reads files; `plugins/folder` shows them; `folder_tabs` in `scope.db` keeps the key.                                                                                                   |
| Harness scan     | One machine's coding agent harnesses at one time, without secrets.                                                 | `packages/harnesses` scans; `packages/protocol/src/harnesses.ts` defines it; `harness_scans` keeps it.                                                                                                   |
| Harnesses tab    | The built-in overview of skills and instruction files per machine, with a full-tab file reader.                    | `apps/desktop/src/plugins/harnesses/` shows it; `apps/desktop/src/harnesses.ts` supplies its state.                                                                                                      |
| Agent sessions   | This computer's T3 Code threads, messages, tokens, cost and tool calls, read on demand.                            | `packages/sessions` reads them in a separate process; `apps/desktop/src/plugins/sessions/` shows them.                                                                                                   |

`packages/protocol` owns shared schemas, wire formats, limits, the discovery
contract, and the HTTP client. It imports no app, filesystem, Electron, or
provider code. [Its README](../packages/protocol/README.md) documents the API.

`apps/desktop` owns persistence, the loopback publishing listener, provider
calls, and the human workspace. Its main process owns database connections,
native APIs, and credentials. `main.ts` starts these resources and closes them
after pending saves finish. `ipc.ts` validates callers and handles the named
operations declared in `bridge.ts` and exposed by `preload.ts`. The card chat
panel is the one exception: it runs in a separate web view with its own
preload, and main accepts its operations only from that view.
`renderer-content.ts` serves the application's renderer files at
`scope://app/` and the ui-sdk browser bundle for sandboxed prototype frames at
`scope://ui-sdk/`. Only the bundle carries `Access-Control-Allow-Origin: *`,
and the scheme is CORS-enabled so frames with an opaque origin can import it.
Electron does not check that header on custom-scheme responses, and the handler
cannot tell which frame asked for a file. The separate host lets a prototype
frame's `csp` attribute allow the bundle and keep the frame out of
`scope://app/`. A prototype or app frame has no preload and cannot reach
`window.scope` or IPC. Every mounted prototype or app frame receives a
host-generated per-mount `channel` nonce in its `<meta name="scope-channel">`
tag, and both `runtime.ts` and the host validate that `channel` on every
`postMessage` in both directions.

`updates.ts` owns the installed app's startup Git check, local build process,
prepared update, and certificate changes that take effect on restart.
`signing.ts` resolves certificate names to fingerprints through macOS Keychain
and opens Keychain Access for setup. `agent-tools.ts` installs and removes the local CLI and
global Scope skills through named IPC operations. `agent-skills.ts` owns
bundled skill links, migration of registered skills CLI copies with backups,
and startup repair. Skill links and the CLI follow the active app build.
`installation-process.ts`
owns cancellation of their child processes. `installation-files.ts` validates
bundle metadata, replaces the installed app bundle, and manages links to
complete app builds and the Applications location. These files contain
installed program code, not artifact or preference storage. The root
`install.sh` maintains a private clone and calls `tools/package-desktop.ts` to
make a Mac app. An optional signing certificate fingerprint is recorded in
the bundle's installation metadata and reused for updates. Build directories
distinguish commits and signing identities; signing private keys stay in
Keychain. No app imports build-tool code at runtime.

The root `install.ps1` builds and packages native Windows 11 x64. Windows keeps
each app build immutable and selects it through `current`, `previous`, and
`prepared` junctions. A stable per-user launcher selects the active build for
the Start Menu. The native CLI launcher and bundled skill
junctions select that same build. Activation changes these references without
replacing an executing binary and restores them on failure. Windows credentials
and desktop data remain in the independent Electron profile. Windows has no
desktop service or remote hub installation.

`credentials.ts` owns desktop credential access. Certificate-signed installations
use `credential-helper.ts` to launch the native `Scope Credentials` executable
in `Contents/Helpers`, implemented in `apps/desktop/native/credentials.m`.
The helper accepts bounded read, write, and delete requests through private
pipes, checks the parent's Scope identifier and matching signing certificate,
and exits after one operation. It accesses the existing profile-specific
Keychain entry. Secrets return only to desktop main and never enter process
arguments or logs. Ad-hoc installations and Mac checkout launches use the
native Keychain module directly; isolated sessions use memory.

On Windows, `credentials.ts` validates a versioned encrypted document and uses
Electron `safeStorage` with DPAPI. `desktop-store.ts` reads and writes its
`windows-credentials` preference row in `desktop.db`. Main supplies the native
protection functions. No plaintext fallback is available. The encrypted record
shares the existing credential operation queue; renderer status reports only
presence, storage mode, or an error. Linux and explicit session overrides keep
credentials in process memory.

`tools/package-credential-helper.ts` builds and signs the helper separately.
Packaging reuses the active build's verified helper when its source, build
options, architecture, and certificate match. The enclosing app signs a
reference to that unchanged executable. This preserves the helper's build
hash, which macOS uses for self-signed Keychain access, across ordinary updates.

`desktop-store.ts` persists settings, workspace groups, and selection.
`library/store.ts` persists tabs, artifact metadata, content references, bytes,
and the Sketchpad draft in `scope.db`. `lifecycle.ts` coordinates opening, closing,
retention, and legacy imports. A saved tab owns its content and draft through foreign
keys. Trash preserves those rows; permanent deletion removes them in one SQLite
transaction. Their contracts live in `settings.ts`, `workspace/contract.ts`,
`workspace/retention.ts`, and
`plugins/sketchpad/contract.ts`, without filesystem or database dependencies.

`library/library.ts` watches publication events, refreshes metadata on
connection, and caches content by revision. The sandboxed React renderer
receives an `ArtifactLibrarySnapshot`. `library/use-library.ts`
tracks unread updates, `workspace/use-workspace.ts` restores and saves tabs,
and `workspace/search.tsx` presents search results. The workspace
component owns layout, dialogs, and shortcuts. `plugins/sketchpad/view.tsx` owns
Sketchpad editing.

## Tabs, plugins, and groups

A tab has a UUID, group UUID, plugin type, title, and versioned JSON state.
Optional validated overlay positions belong to the desktop tab contract and
use the existing SQLite tab record. Old records without positions use the
controls' default locations.
Groups have their own UUID and an owner reference with a kind and ID. Owners
are independent of tab lifetimes. The current desktop opens publications in
one local workspace group. Group indicators and agent-facing group selection
are not exposed. `source.sessionId` remains publication provenance.

`workspace/` owns navigation, selection, closing, saved records, and event
routing. `workspace/tab-host.tsx` supplies `TabContext`, including
`setTabCommands` so active tabs contribute typed commands to the Current tab
section of `Cmd+K` without workspace-level plugin special-casing. File views load on first
selection and remain mounted across tab switches. The Sketchpad loads the same
way and stays mounted while hidden. The error boundary in `tab-host.tsx` contains a
failed view. Unknown plugin types and unsupported saved state remain stored and
display an unavailable view.

Each directory under `plugins/` owns one built-in implementation. `file/`
keeps the existing image, Markdown, HTML, text, and download fallback views
together. `sketchpad/` owns the built-in Excalidraw editor, its Reset and
undo window, and its draft contract. `canvas/` owns canvas tabs: the board,
card types, thumbnails, and card chat main handlers; main writes
every change. `app/` owns standalone `app` tabs (Edit and Use modes, creation,
and promotion from Canvas prototype cards), registers `scope:create-app`,
`scope:promote-prototype-to-app`, `scope:app-capability-invoke`, and the
consolidated `scope:app-command` / `scope:app-event` IPC unions exposed through
`window.scope.app` (with typed renderer helpers and multiplexed event subscription in `plugins/app/ipc-client.ts`, plain `AppFrameSession` iframe session management in `plugins/app/frame-session.ts` consumed via `useSyncExternalStore` in `plugins/app/frame-host.ts`, migration state in `plugins/app/use-app-migration.ts`, and decomposed console file panels in `plugins/app/console-file-{tree,editor,history}.tsx` and `console-checkpoints-panel.tsx`),
and shares record contracts
(`canvas-records/`), prototype assembly, tools, offscreen runs, ui-sdk runtime,
and frame controls (`prototype/`),
the chat slot (`card-chat/`), and capability/window plumbing (`capabilities/`)
without importing `plugins/canvas/`, `plugins/github-workspace/`, or
`plugins/pull-requests/`. `capabilities/` owns the shared capability registry
(with transitive `requires` dependency enforcement), main-process enforcement and
frame registration, shared HTTP(S) external-link validation and `will-frame-navigate`
guards (reused by `github-workspace` and `pull-requests`), shared floating-window
rendering and `windowJSON` validation, and the modular `@scope/app` SDK (`capabilities/sdk/`)
built into separate live (`scope://ui-sdk/app.js`, excluding preview stubs and `MemoryVfs`)
and preview (`scope://ui-sdk/app-preview.js`) bundles selected at HTML assembly time. App `meta` may declare `api: 1` and requested capability
names, while actual grants live in main-owned `app_capabilities` and are toggled
only by the person in Edit mode. Default-on capabilities are `external-links`
(capture-phase `#hash` scrolling and link/`window.open` interception in-frame,
hover/focus destination preview reported over the channel nonce and rendered
outside the iframe by the host, rate limiting, `will-frame-navigate` backstop
blocking all non-`about:srcdoc` navigations, and host-owned per-app confirmation
policy: default `"agent-confirm"` prompting during active agent turns, live UI
drives, or AI runs, optional `"always-confirm"` prompting on every click, and
optional `allowedDomains` where domains outside the allowlist always prompt with
parsed origin/path visibility and long/query URL warnings) and `windows`
(saved app screens only with 64 KiB JSON context, no raw HTML, cap of 8 sandboxed
windows, tab-scoped broadcast, and cleanup on close or revoke). Opt-in `vfs`
(`defaultOn: false`) gives each app tab a private Unix-path virtual filesystem
stored in `scope.db` (`library/app-vfs-store.ts`, 1 MiB content chunks, atomic
multi-op `apply`, optimistic `ifVersion`, revision history with explicit authors,
soft delete with last-10 pruning, person-only `restore`, and sequential change
feeds). Frames access VFS through `@scope/app` (`vfs.*` and `vfs.toBlobUrl`
via `URL.createObjectURL`, never `scope://`) scoped to the registered `tabId`;
built-in app chat receives `vfs_*` tools (`capabilities/vfs/agent-tools.ts`) when
`vfs` is granted, enforcing the grant dynamically per call with `agent:<harness>`
authorship and ledger entries. Each `app` tab also includes a collapsible bottom
Debug Console (`plugins/app/debug-console.tsx`, toggled from the Edit toolbar or
`Cmd+K` in Edit and Use modes, and closed automatically when entering fullscreen
View/Present) docked inside the app column clear of `ChatSlot`. Its Activity tab
streams committed entries live from `app_capability_log` with status, actor, and
capability filters, routine-read hiding and consecutive-read collapsing, and
expandable call details. When `vfs` is granted, its Files tab subscribes to VFS
change and delete feeds, previews files safely through `renderer/file-views.tsx`
(always rendering HTML/SVG as source text), and invokes main-process person-only
VFS IPCs (`author: "person"` in both `app_vfs_revisions` and `app_capability_log`)
for creation, inline `ifVersion`-checked edits, rename, delete, export via native
save dialog, revision history, and one-click `restore` from Recently Deleted. Its UI & Errors tab surfaces live uncaught errors from main and floating frames,
streams bounded live UI drive action traces (actor, tool, window, status, `causeId`,
and duration), and queries `prototype:snapshot` over the validated channel nonce for
live `ui-sdk` component inspection. Each sandboxed app frame installs one shared
WebMCP registry (`capabilities/webmcp.ts`) on both `navigator.modelContext` and
`document.modelContext` (defensively wrapping any native `modelContext`), automatically
bridges `@ui-sdk/web`'s `registerTools(agent, { allow })`, and reports bounded tool
descriptors to main per mounted window. Main (`capabilities/live-drive.ts`) enforces
strict namespaces (`ui_snapshot`, `ui_query`, `ui_act`, `ui_navigate`, custom
`app_<name>` with invalid names rejected, separate from host `vfs_*`, `github_*`,
`web_*`, and `scope_*`), a single-driver lock per app tab, a live **"Agent is driving
this app"** banner with a **Stop** button, `edit_prototype` refusal during active
drives, `data-agent-confirm` person approval (which guards against the driving agent
invoking marked controls without approval, not against the app's own code sharing the
frame; the frame runtime ignores untrusted synthetic confirmation replies and the host
gates prompts on the active drive), Option A external-link confirmation,
30-second execution timeouts (paused while a confirmation prompt is open, with a
5-minute outer cap), 64 KiB result caps, and `causeId` causal tracing linking driven UI
steps to downstream capability calls in `app_capability_log`. Built-in app chat
receives `use_app` via the generic `extraTools` provider, while external agents use
authenticated `POST /v1/apps` (`library/apps-http.ts`, `packages/protocol/src/apps.ts`,
`irudd-scope app ...`) for `list`, `tools`, live `drive`, and granted `vfs` operations
(`author: "cli"`); paired hubs forward `/v1/apps` while connected and store no app state.
App SDK compatibility (`meta.api`, currently `1`, mapped through
`SUPPORTED_API_MODULES` in `prototype/contract.ts`) and data layout versioning
(`meta.dataVersion` compared against host-owned `app_data_state.data_version`, never
writable by app scripts) guard live `app` tabs across upgrades. Bumping `meta.dataVersion`
from `M` to `N` in `edit_prototype` requires `migration` records (`export async function
migrate(vfs)`) for every step `M+1..N` in the same atomic edit. `capabilities/migrations/`
runs forward migrations through a Copy → Migrate → Smoke-boot → Atomic Swap pipeline in a
hidden offscreen window (`scope://app/migration-runner.html`, no preload) whose
`sandbox="allow-scripts"` iframe uses strict VFS-only CSP (`default-src 'none'; script-src
scope://ui-sdk 'unsafe-inline'`) and exposes only the cloned VFS (blocking network, links,
windows, and GitHub), then smoke-boots the new app code offscreen against a throwaway copy
of the migrated clone before swapping live VFS, bumping `data_version`, and saving a paired
`(code + VFS)` checkpoint in `app_checkpoints` / `app_checkpoint_entries` (retaining up to
5 per tab without duplicating `app_vfs_chunks`). Dry runs stop before swapping and display
the file diff in the migration banner and Debug Console Files tab; failed scripts or
smoke-boot errors discard the clone untouched. When `code < data` (such as after Undo
across a schema bump) or `meta.api` is outside the supported range, the app opens in a
read-only safe state offering paired checkpoint rollback (restoring both VFS data and code
revision after explicit confirmation) or Ask agent to upgrade/fix (pre-filling the Edit
chat composer via `scope:chat-prefill` when card chat is on). For non-deterministic
refactors, Migrate with agent on a copy clones live VFS into an isolated staging copy that
Edit-mode `vfs_*` agent tools target while live data stays untouched until the person
reviews the diff in Debug Console Files and clicks Apply or Discard. Canvas sketches
and offscreen `runFrame` executions run in preview mode (`isPreview === true`),
run an ephemeral in-memory VFS (optionally seeded from a `data` record named
`vfs`), never register with main, and never write to `app_capability_log` or
SQLite VFS tables. `harnesses/` owns the Harnesses overview, its reader and its
IPC operations; it keeps no tab data of its own. A plugin can render
content without referencing a library item. Publication support is an optional
registration. These are trusted modules in one renderer.
Published HTML is trusted agent output and runs in an iframe without added restrictions.
Folder tab files are not published output, so their HTML previews are the exception below.

`plugins/registry.ts` registers process-independent saved-state validators.
`registry.renderer.ts` registers views; `registry.main.ts` registers
main handlers. Main validates callers before invoking those handlers. Plugins
use shared contracts and host operations. Lint rejects imports between plugin
implementations and imports of registries from inside a plugin.

`plugins/events.ts` defines validated domain events. A tab emits through its
context, and the router attaches its tab and group IDs. Other open tabs in
the same group receive matching subscriptions; the sender receives no echo.
Host subscribers can observe all groups. Subscription cleanup and membership
checks prevent delivery to closed tabs. Listener failures do not stop other
listeners. Event payloads are neither persisted nor replayed.

The renderer saves current membership before forwarding an event through
named IPC. Main validates the envelope against saved open tabs before invoking
its `onTabEvent` subscribers. Saving documents and other operations that need
a result use named async operations. Event delivery does not acknowledge a
listener's work. New tabs load current state through library or plugin queries.

## CLI and forwarding

`packages/cli` detects file kinds, gathers inexpensive provenance, and publishes
through the protocol client. It does not read transcripts or launch agents.

`apps/hub` authenticates and forwards requests and event streams. `state.ts`
owns hub configuration, pairing expiry, and credential hashes in `hub.db`.
`paired-server.ts` owns live relay transfers and always stores opted-in
publications through the same tab-first protocol. `publication-queue.ts`
stores their metadata and bytes in `hub.db`, capped at 50 tabs with a fixed
48-hour expiry. `publication-delivery.ts` delivers complete entries through
the existing desktop-initiated relay while connected and retains conflicts for inspection.
Transient delivery failures use a bounded exponential cooldown. Desktop
`remotes.ts` reconnects enabled remotes on the Electron resume event, sending
a one-time authenticated wake header that resets the hub cooldown. Ordinary
reconnects respect it. Retry timing is temporary process state; queued content
remains in SQLite.
`artifact-metadata.ts` retains up to 1,000 recently observed artifact records
in hub SQLite for 48 hours. Opted-in update reads can use their saved IDs,
names, titles, and revisions while offline. Delivery checks the saved revision
against the desktop before writing. Unpairing clears both metadata and queued content.
The hub has no provider credentials. For memory sync it runs the remote
user's own `git`, `gh`, and `irudd-okf`; see Personal memory. Other offline requests return 503;
a failure during a live stream closes the response.

The desktop's `remotes.ts` opens an authenticated HTTPS event connection to each
enabled hub. When a local CLI request arrives at a hub, the desktop opens the
request-body and response transfers. Every connection starts at the desktop, so
remote hosts need no inbound route to it. Shared relay and pairing contracts
live in `packages/protocol/src/remote.ts`. The desktop only forwards validated
artifact API requests to its own publishing listener.

`packages/cli/src/setup.ts` installs the user service, bundled skill, and a
dedicated Tailscale Serve route. It invokes the installed hub executable to
configure hub-owned state. `install-cli.sh` and `tools/package-cli.ts` install
the standalone CLI with its runtime and hub payload. They do not install the
desktop or operate another machine over SSH.
`packages/cli/src/skill.ts` owns standalone skill links, installed-content
validation, and repair. The hub invokes the installed CLI's `skill check` and
`skill sync` commands rather than importing CLI internals.

The installed desktop's `remote-updates.ts` requests the running app's exact commit
through an authenticated hub update endpoint after connection. It never uses a
prepared desktop build. The hub's `updates.ts` owns update requests and status
in `hub.db`. Its `update-runner.ts` runs in a separate systemd user service,
builds the requested commit, activates the remote tools together, and checks
the restarted hub. It restores the previous build after a failed restart.
Only commits on the fixed repository's `main` history that descend from the
installed remote commit are eligible. Remote update status is independent of
artifact forwarding and buffered delivery.

The update endpoint is additive. Older hubs keep forwarding and report a
missing endpoint, which the desktop explains as requiring a manual installation
update. Desktop versions must continue to work with the previous remote protocol
while remotes build or remain offline. Persisted update status adds a settings
entry without changing existing hub configuration or credential fields.

Dependencies point from each app and CLI toward the protocol. Apps do not
import one another's source. Keep responsibilities together until splitting
them solves a concrete problem. Do not add generic service or adapter layers
just to apply an architectural pattern. Rename callers, tests, and current
docs together when terminology changes.

## Publication and persistence

Opening Scope starts the loopback API and writes its endpoint and bearer token
to a private discovery file. Local CLI calls discover them automatically.
Explicit endpoints require explicit credentials. Remote callers use their
local hub discovery file, or a private HTTPS endpoint with explicit credentials.
Both listeners bind to loopback. Paired hubs have separate local publishing
and desktop connection credentials. One-time pairing exchanges a short-lived
secret for a connection credential in the desktop's protected store; hub SQLite retains
only its hash. Desktop SQLite stores remote names, endpoints, and enabled state.

The original direct-forwarding hub mode remains available with `SCOPE_ENDPOINT`
and `SCOPE_TOKEN`. It requires the hub to reach the desktop and uses its
publishing token. It does not participate in pairing.

Closing the last window quits Scope and stops publication. The connection
file remains, so its presence does not establish that the desktop is running.
A lost response can leave the caller uncertain whether a write committed.
Read the current artifact before retrying an uncertain update.

Publication first commits a queued tab. Content uploads reference that tab;
metadata publication requires both the tab and its uploaded content. Shared
bytes have a reference for each owning tab. The revision check and metadata
write share a SQLite transaction. A small revision counter prevents an old
update from matching an artifact recreated under the same ID.

Closing a permanent tab marks its saved document hidden, reorders it to the
end of the workspace, and selects another visible tab when available. Hidden
tabs remain mounted and appear in the drawer, except built-in workspace-control
tabs (`memory`, `prompts`, `sketchpad`, `harnesses`, `sessions`) that search's
Workspace controls open; reopening clears their hidden state with the same UUID
and order. Plugin contracts in `plugins/registry.ts` use a three-way `category`
to distinguish built-in tabs (`category: "builtin"`, single-instance per type,
always permanent, type-locked, excluded from the drawer, and never trashable),
app tabs (`category: "app"` for `pull-requests`, `github-workspace`, and `app`,
multi-instance, always permanent with no temporary toggle, type-locked, hide on
normal close, and trashable through explicit trash actions), and default
document/artifact tabs (`file`, `folder`, `plan`, `retro`, `canvas`, with
`permanentOnCreate: true` on `canvas` so it starts permanent while still
allowing permanence toggles). A document tab becomes an app tab only when its
artifact kind matches that app type, and built-in or app artifacts open only in
their own tab type. Built-in and app tabs never change type. Built-in tabs
without an artifact reopen their existing tab per type. Closing a temporary tab
or explicitly moving any trashable tab to Trashcan sets its trash timestamp and
clears any active `github_workspace_state` syncing state atomically in SQLite
while retaining its content references, metadata, name, and draft, and cancels
active background work such as GitHub/PR sync or running card chats. The desktop
lifecycle coordinates retention changes and notifies the renderer with a
retention snapshot containing both retained tabs and a precomputed
`TrashSummary` (skipped when Trashcan is empty), and the renderer removes
trashed tabs from its workspace. The renderer reports visible strip tabs, or the
selected fullscreen tab, and flushes pending writes before requesting cleanup.
Main validates each request and uses its own clock. Temporary tabs outside the
strip for 24 hours enter Trashcan; permanent and always-permanent tabs skip that
step. Seven days in Trashcan or explicit emptying deletes the records. Restore
retains the UUID and permanence, clears any saved hidden state and stale
syncing state, resets visibility time, appends the tab to the strip, and resumes
background sync when applicable.

Permanent deletion cascades through metadata, content references, drafts, and
plugin-owned tables (`pull_requests_*`, `github_workspace_*`, `canvas_*`,
`retro_*`). Shared bytes survive until their last tab reference disappears. The
CLI/API delete command retains this immediate deletion behavior. Empty-trash
confirmations display the local-only data counts (local notes, snoozes, apps,
VFS files, canvases, and cards) carried on the retention snapshot synchronously,
and empty-trash requests include tab IDs and trash timestamps so an old
confirmation cannot delete a restored tab. Trashed names remain reserved and
publications reject writes to trashed tabs. Publication list and read APIs still
include retained artifacts; the renderer excludes trash from arrivals and
ordinary search. Queued uploads expire after fifteen minutes without
publication. Successful publications open automatically without a fixed tab
count limit. Startup and maintenance reclaim expired staging references.

The store serializes publication and deletion commits with their SSE notifications,
so a delayed close response cannot announce a deletion after explicit recreation.
Desktop main replaces its list on
reconnection and applies events received during the refresh. Deleted content
leaves the cache and cancels pending loads. Saving a tab or draft updates an
existing tab only, so a late callback cannot recreate a deleted tab. Opening a
publication checks its revision in the same transaction that opens its tab;
an obsolete request cannot open a replacement published under the same ID.

On shutdown, main asks the renderer to flush pending writes for tabs left open.
If flushing fails, the user can keep Scope open or explicitly quit without
those changes. Workspace layout remains in `desktop.db`; tab records and drafts
remain in `scope.db`.

`packages/sqlite` runs SQLite shrinking in a separate process and schedules it
for each database independently. Desktop and hub use it with the shared
maintenance contracts in `packages/protocol`. It owns no application records.
Manual desktop shrinking covers both desktop databases; hub management shrinks
only its local `hub.db`. [Storage](storage.md) defines the interval, threshold,
staging expiry, and recovery limits.

See [storage and recovery](storage.md) for locations, backup, and supported
imports. Persisted contract changes must preserve existing data or define a
migration before implementation.

## Desktop security and generation

The renderer has no Node integration. Main validates IPC callers and inputs.
The preload exposes no arbitrary filesystem, shell, fetch, or secret-reading
operations. Artifact rendering receives content and metadata, not credentials.

HTML runs unchanged in an iframe with scripts, forms, popups, nested frames,
and external resources enabled. Scope adds no iframe sandbox, content security
policy, network filter, or permission denial. The document shares the workspace
origin and can access its parent. Chromium's normal web rules, including CORS,
still apply. HTML files previewed from a Folder tab use the same unrestricted
iframe rendering. Desktop main's `external-links.ts` redirects HTTP(S) document
navigation and popups to the default browser, preserving the artifact in Scope.
It leaves embedded frame loading, embedded form results, downloads, and in-page
anchors in the document. PR inbox handlers run first to retain their validated
link operations and error reporting. Markdown omits raw HTML and replaces links
and images with text.
Artifact downloads use a save dialog in main.

Because a published page can call whatever the workspace preload offers, card
chat never goes through it. The chat panel is a separate `WebContentsView`
loading `scope://app/chat.html` with `chat-preload.cjs`. Main answers its send,
approve, stop and undo operations only when the sender is that view's main
frame on that page, and the view refuses navigation, popups and webviews. The
workspace page only tells main where the panel goes and which card it is for.

Card chat runs the person's own `claude` through the Claude Agent SDK, found the
way the harness scan finds it (`~/.local/bin`, then the PATH `harnesses.ts`
builds). The SDK's own bundled programs are left out of the install. Scope keeps
the SDK's defaults, so the session loads the person's settings, tools and MCP
servers, and adds only its card server and the approval answers from the panel.
Before the first message Scope asks the program which account it uses and stops
unless it is a Claude plan login: an API key or another provider turns chat off
rather than billing the key. Each card's session runs in its own
`<OS temp>/scope-card-chats/<card id>-<profile tag>` folder, where the tag is
a short hash of Scope's data folder so two profiles never share one. It runs in
its own process group, so closing the card's editor, quitting Scope or the
program exiting stops everything it started. A later message
resumes the saved session ID.

Card chat can also run the person's own `codex app-server`, found the same way,
speaking its JSON lines over stdin and stdout. Scope needs Codex 0.169.0 or
newer, read from the `initialize` answer, because older app servers lack the
dynamic tools it uses. It asks `account/read` first and runs only on a ChatGPT
login; an API key turns chat off. Each card gets one thread in its own folder,
started with the open card's tools as dynamic tools and resumed with
`thread/resume` after a restart. If resuming fails, the next message starts a
new thread and the panel says so. Command, file and permission approvals come
to the panel; other server requests are refused.

Unpackaged builds started with `SCOPE_TEST_SCRIPTED_CHAT=1` register neither
program. Card chat then talks to the scripted agent in `chat/scripted.ts`, which
runs in main, starts no process and plays the steps a test put on
`globalThis.scopeScriptedChat` against the open card's real tools. The test
fixture always sets it, so tests cover the card tools, the chat service and the
panel without finding or starting the person's `claude` or `codex`. The
programs' own harnesses, `chat/claude.ts` and `chat/codex.ts`, are not covered
by it.

Settings chooses the program, model, reasoning level and speed for every card
chat, stored with desktop settings. The panel has no menus; its header only
names what runs. To fill the menus, Settings calls `cardChatPrograms` on the
workspace bridge, which main answers only while card chat is on. To list a
program's models, main starts it in `<OS temp>/scope-card-chats/` without
sending a message: Claude's `initialize` answer lists its models, and Codex
answers `model/list` after the same version and login checks a chat makes. A
program that is not signed in with a plan offers no models and says why. A
program that doesn't answer within 30 seconds is stopped with its process
group, and quitting Scope stops any listing still running. Published pages can
call `cardChatPrograms` too, so main answers from each program's last list and
starts the program only when it has no list yet, or for a `refresh`, which
Settings sends when its section opens. A program is listed again at most once
a minute; a refresh within that minute waits for it, and requests share a
listing that is running. Settings first shows the last lists and then the
newer ones. `resolveChoice` in the chat contract checks the saved choice
against the last list: a model the program no longer offers becomes its
default model, and a reasoning level or speed the model no longer offers
becomes the model's default. Settings, the chat header and each message use
its answer, and before Scope has a list, the saved choice as it is. Unpackaged
builds read `SCOPE_TEST_MODEL_LIST_TIMEOUT` and
`SCOPE_TEST_MODEL_LIST_COOLDOWN`, in milliseconds, so tests can shorten both
limits. Each
message fixes the program and choice when it is accepted, so a change made
while the program starts applies from the next message. Codex
gets the model, `effort` and `serviceTier` on every `turn/start`, and the
standard speed sends a null tier to clear an earlier one. Claude gets
`--model`, `--effort` and a `fastMode` setting when its program starts, and
`setModel` and `applyFlagSettings` before a message when the choice changed.
Choosing the other program makes the next message start a new conversation
with it. With no choice saved, chat uses the first installed program and its
own defaults.

Each card type registers its tools in `cards/registry.ts` (for example
`cards/boxes/tools.ts` for boxes and `prototype/tools.ts` for prototypes): a
read tool, an edit tool and optional extra read-only tools, each with its own
name, panel label, description and Zod parameters. Boxes cards name them `read_diagram`
("Read card") and `edit_diagram` ("Change card"). Prototype cards name them
`read_prototype` ("Read prototype") and `edit_prototype` ("Edit prototype"),
with `read_ui_sdk_docs` ("Read ui-sdk docs") and `inspect_prototype`
("Inspect prototype") as extra tools. `chat/service.ts` binds them
to the chat, and both harnesses offer exactly that list: Claude through the
`scope` card server, and Codex as dynamic tools whose JSON Schema comes from
the Zod parameters with only the keywords Codex reads. These tools act only on
the open card, so Scope answers their permission checks itself and asks the
person about every other tool. Scope checks each call's parameters before it
runs. The read tool describes the content and records the version the agent
read. The edit tool's `plan` turns the agent's changes, such as adding a box
next to another one, into ops. Each edit call is
one committed change by the agent, checked against the version the agent last
read the way a person's change is, and tagged with the chat turn's ID. A call
with an optional `requestId` is matched against the agent's own request, so a
retry gets the first answer, warnings included. Undo turn undoes every change
of that turn as one step of the person's. It undoes them newest first, each
keeping fields anyone changed after it, so a person's edit made during the turn
stays. When history is trimmed, a turn's changes go together, so Undo turn
never undoes only part of a turn.

The read tool also returns a PNG picture of the whole card, so the agent can
see overlapping text, labels on borders and lines drawn over each other.
`chat/card-image.ts` keeps one hidden offscreen window that loads
`scope://app/card-image.html` with no preload. The page draws the content with
the card type's image layer from `cards/views.ts`; for boxes that is the
editor's own `DiagramLayer` with nothing selected, so text wrapping, clipping,
curves, arrowheads and label places match the editor. The board's lighter SVG
picture is not used, because it lays out labels differently. The page measures
the drawn parts, scales the content down to fit 1,600 pixels on its longest side
with a 24-pixel margin, and main captures it through the window's DevTools
protocol at a fixed page size and pixel density, so a small screen or a
high-density display gives the same picture. The text answer's `picture` field
gives the size, the scale and the card point at the top-left pixel. Calls take
turns in the one window, which closes after five idle minutes or a crash and
opens again on the next read. When drawing fails or takes over 15 seconds, the
read still answers with the records and a note that no picture was available.
Claude gets the picture as MCP image content and Codex as an `inputImage` item.
Pictures are never stored.
A card type whose image page draws nothing sets `picture: false` on its read
tool, so its reads skip the window and carry no `picture` field. A card type
whose picture needs the card to run, such as `prototype`, gives its read tool a
`run` instead, which takes the picture with a frame run as described below and
adds what the run found to the answer. A prototype read runs the default screen
at the card's viewport, desktop for Fit, and adds the screen and size as
`picture` and the uncaught `errors` its scripts threw while starting. A
prototype with no screens is not run.

The prototype edit tool applies a list of changes in one call, all or none. It
adds, upserts, updates and removes meta, screen, style, script and data
records, and `patch` replaces text in a screen's html, a style's css or a
script's js when the text occurs exactly once; a missing or repeated match
refuses the whole call. New screens, styles and scripts get fractional order
keys after their kind's last record, or before or after a named one.
`read_ui_sdk_docs` reads through `prototype/catalog.ts`, which answers a
topic from the docs the desktop build copies to `dist/ui-sdk-docs/`: the
`llms.txt` component index, one `components/<name>.md` page or section, one or
more `custom-elements.json` entries, or a summary or the source of `web.css`.
Page and tag names are checked against the bundled index and manifest, extra
tools read only files inside main's build folder, and each answer is cut to
16,000 characters with a note on how to read the rest.

`inspect_prototype` lets the agent try the saved prototype. Extra tools get
`runFrame`, which runs a document in the hidden window of `chat/card-image.ts`: the image page
puts it in an iframe at its top-left corner with the given size, `sandbox` and
`csp` attributes, waits up to 10 seconds for the frame's load event and its
ready message, then posts each command as `{ type, id, input }` and waits up to
20 seconds for the reply with that `id`. The window lets a subframe navigate
only to `about:srcdoc`, so links inside the frame go nowhere. Main captures the
frame as PNG and removes it, so its scripts stop. Each run starts over from the
saved card with the editor's sandbox and content policy, on the asked screen
at the desktop (1280×800) or mobile (390×844) size, or a custom width and
height from 240 to 1,600 pixels. Every prototype run first sends
`prototype:settle`, which waits for the frame's fonts and two animation
frames, at most two seconds. It sends the agent's `steps` to `prototype:act`,
which settles again after the steps so opened dialogs and popups are drawn, and
its `query` to `prototype:query`, then reads `prototype:snapshot` and
`prototype:errors`; `runtime.js` answers them through ui-sdk's `createAgent`.
The answer gives the screen the frame ended on, the viewport size, the errors,
the snapshot, `actResult`, `queryResult` and the picture. A run takes turns with card pictures and fails after
60 seconds, which also replaces the window. Nothing it does reaches the card or
the person's editor.

A card type can capture its board thumbnail the same way: `cards/registry.ts`
maps the type to a function that turns its content into a frame run, and
`thumbnails.ts` in main runs it in the same window when the board asks through
`scope:canvas-thumbnail` with the tab and card IDs. Main reads the saved card
itself, so only stored content runs. A prototype's run is its default screen,
before any input, at its mobile size when its meta viewport is mobile and at
the desktop size otherwise, captured at half scale. Main keeps each thumbnail
in memory for the card version it was captured from, the 200 most recently
asked for, so redrawing the board reuses it and a new version captures again.
Thumbnails are never stored. A run that fails or never starts leaves no
thumbnail.

OpenRouter provides voice generation and optional app AI models. The settings form submits a new key to main and clears the input after saving.
Main stores the key through its credential store in a profile-specific macOS
Keychain entry or a Windows DPAPI-encrypted record in `desktop.db`, and returns
only presence or an access error. Linux and isolated development sessions
keep keys in memory. Plaintext provider keys never enter SQLite, the hub, renderer,
VFS, app frames, or artifact content.

Voice generation and app AI models each require an explicit opt-in stored with desktop
settings (`voiceGenerationEnabled` and `appModelsEnabled`, both off by default).
Ordinary settings reads and writes do not access provider credentials. The
OpenRouter settings section checks key presence through a named desktop IPC
operation regardless of feature switches. Saving and removing the key do not
require voice generation or app AI models to be enabled.

### App AI model capability

Standalone `app` tabs can opt into the `ai` capability (`defaultOn: false`). Settings maps
model roles (`fast`, `smart`) to OpenRouter model IDs and sets a global daily spend cap;
each app's host-owned `app_capabilities.config` sets optional per-run and per-app daily
spend caps and optional role overrides (never writable by app scripts or VFS).

`capabilities/ai/runner.ts` runs the streaming completion and tool loop in Electron main
using `capabilities/ai/openrouter.ts` (reusing `apps/desktop/src/openrouter.ts`'s `/generation?id=`
billing lookup when `usage.cost` is omitted). `@scope/app` exposes `ai.run` and
`ai.complete` over the channel-nonce `postMessage` bridge, streaming text deltas and
tool-call updates back to the calling frame and supporting caller abort. Tool loops combine
explicitly requested granted host tools (`vfs_*`, `github_*`, and `web_search`) executed in
main with live page WebMCP tools (`ui_snapshot`, `ui_query`, `ui_act`, `ui_navigate`,
`app_<name>`) executed via `live-drive.ts` under `data-agent-confirm` and external-link
confirmation. Unknown or ungranted tool names fail before any OpenRouter request is sent,
and `vfs_*` tool calls check the app's `api` and `dataVersion` compatibility before touching
live VFS data.

Opt-in `web-search` (`defaultOn: false`, `requires: ["ai"]`) exposes `web_search` as an
explicit main-process tool inside `ai.run({ tools: ["web_search", ...] })` rather than
enabling OpenRouter `:online` across normal turns. New searches run through OpenRouter's
web plugin (`plugins: [{ id: "web", max_results }]`) on the configured `fast` model role
using the shared Keychain/DPAPI API key, count toward the exact same per-run, per-app daily,
and global daily spend caps (`app_ai_spend` plus in-flight spend reservations), and record
`capability: "web-search"` entries linked by `causeId` in `app_capability_log` without
dumping raw page bodies. `capabilities/ai/web-search.ts` enforces huge-result guards:
canonical HTTP(S)-only URL validation (stripping embedded credentials, rejecting non-HTTP(S)
schemes, deduplicating by canonical URL), bounded per-tab in-memory LRU caching (16 searches
per tab, 10-minute TTL, cleared on revoke/close/dispose), distilled compact snippets and
summaries, top-N paging (`cursor`, zero extra spend), single-result detail lookup
(`resultId`, zero extra spend), and strict per-item and 64 KiB JSON-escaped UTF-8 caps.

Main enforces active-tab-only starts, one live run per app (reserved synchronously before
any `await` across main and floating frames), step caps (default 8, max 16), a 3
consecutive identical tool calls breaker (canonicalized arguments), 30-second tool timeouts,
64 KiB JSON-escaped UTF-8 tool-result caps, and per-run / per-app daily / global daily spend
caps (smallest wins, stopping immediately if step cost cannot be determined). Frame reloads
(channel-nonce replacement), closes, tab hiding/trashing, `ai` revocation, or switching
`appModelsEnabled` off immediately abort in-flight OpenRouter and live-drive requests with
no automatic retry, recording `interrupted, charge uncertain, no retry` in
`app_capability_log`. Offscreen and Canvas preview runs return deterministic placeholder
output (`{ preview: true }`) with zero IPC or network calls. Each run writes one grouped
entry in `app_capability_log` linked by `causeId` to every tool call it invoked.

The HTTP API accepts finished artifacts and narrow speech-generation requests.
It does not expose arbitrary provider requests or the Sketchpad. Scope does not
run or coordinate the coding sessions that publish to it. The only agent it
starts is the person's own program in card chat.

### Coding session notifications

Codex, Claude Code, or the enclosing host owns the coding session, its tools,
and its lifetime. Scope's desktop and hub do not launch those processes or
retain their transcripts. A named retrospective identifies the document; the listener's
explicit host and thread arguments select the session. Publication provenance
such as `source.sessionId` does not establish a connection.

```text
Human records a retrospective decision, comment or request
  |
  v
Scope desktop main -- GET /v1/events (SSE) -- [optional paired hub]
  |                                                        |
  +-------------------- direct or relayed ------------------+
                              |
                              v
               irudd-scope retro watch NAME
               filter by retro; reread saved records
                              |
             +----------------+------------------+
             |                |                  |
       --codex-thread    --claude-channel     --t3-thread
             |                |                  |
       WebSocket RPC     MCP over stdio     authenticated HTTP
             |                |                  |
       Codex App Server  Claude Code host   T3 orchestration
       thread/read       notification:      thread.turn.start
       idle: turn/start  claude/channel     (host owns queue)
       busy: turn/steer       |                  |
             |                |                  v
             +----------------+----------> existing agent session
```

The adapters live in `packages/cli/src/agent-notifications.ts`. The Codex listener
connects to the App Server that owns the existing thread, initializes its RPC
connection, and reads that thread before delivering notices. For an active turn
it supplies the expected turn ID when steering. An unrelated App Server cannot
reach a terminal session owned by another process. T3 sessions use the T3
adapter and T3 thread ID, rather than the provider's Codex thread ID.
The T3 adapter uses its host environment defaults or an explicit endpoint. It
allows HTTP to loopback and numeric addresses assigned to the same machine;
other machines require HTTPS. The host or a service manager owns the listener
process so it can outlive the tool call that launches it.

For Claude, the direction of process ownership is reversed: Claude starts the
configured Scope CLI as a stdio MCP child, initializes its channel, and receives
`notifications/claude/channel`. Closing the input pipe stops the listener. The
channel requires support and enablement in that Claude host. Scope cannot wake
a closed Claude session. The [agent connection instructions](../.agents/skills/irudd-scope/references/agent-connections.md)
contain the commands and host configuration.

A listener reconnects after a Scope event-stream disconnect and rereads the
saved retrospective records. Stop it when the task ends. Finishing or deleting
the retrospective, or loss of its working directory, also stops it. A host delivery error ends the listener with a
diagnostic; inspect the session before retrying uncertain delivery.

## Prompts

`packages/protocol/src/prompts.ts` owns the fixed text-to-image structure,
validated library/workspace contracts, sentence assembly and command guide.
`library/prompt-store.ts` stores the singleton workspace, library items, image
references and mutation receipts in `scope.db`. It uses ArtifactStore's existing
serialized mutations and post-commit events. Item revisions protect curation;
a separate workspace revision protects copied text. Deleting a selected item
detaches its reference while retaining copied text in the same transaction.
`library/image-validation.ts` validates PNG containers for Prompts;
`library/prompt-image.ts` validates PNG/JPEG/WebP example metadata with
`image-size`, without changing original image bytes.

`library/prompt-http.ts` serves narrow authenticated commands, currently owned
item images, and a library-only ZIP created with `fflate` from one SQL snapshot.
The CLI reads explicit image files and downloads exports through the shared
client. The hub forwards the allowlisted routes while connected and stores no
prompt content or offline mutations. Live events carry workspace/library
revision invalidations. Reconnecting consumers reread current state because the
stream has no replay. Shared contracts contain no desktop layout or IPC state.
See the [protocol](../packages/protocol/README.md#prompt-library-and-current-workspace)
for commands, bounds, image ownership and concurrency behavior.

The desktop `plugins/prompts/` plugin owns the current editor, picker, save
coordination and recovery UI. Its named main handlers validate commands and
return item images without exposing publishing credentials. The plugin's
versioned tab state stores only its divider setting. Local recovery drafts use
`scope.db`'s existing `tab_drafts`, checked against the owning Prompts tab, and
retain the latest local document separately from an uncertain dispatched write.
The plugin registry creates the singleton at startup while preserving existing
selection and stored hidden state. Library event and reconnect subscriptions
invalidate clean editor state and visible picker reads without navigation.
