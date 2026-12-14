# Storage and recovery

Electron main owns Scope's persistent data. The first table gives macOS defaults.
Use the [development environment variables](development.md#isolated-development)
to select separate directories for development.

| Data                | Location                                                       | Contents                                                                                                                                                                                                                                                                                            |
| ------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Artifact library    | `~/Library/Application Support/irudd-scope/artifacts/scope.db` | Active, queued, and trashed tabs, retention timestamps, published metadata, content references, bytes, the Sketchpad drawing, canvases, retro reports and independent session tracking.                                                                                                             |
| Desktop preferences | `~/Library/Application Support/irudd-scope/desktop.db`         | Provider settings, app AI model roles and spend ledger, the card chat switch and its program choice, whether the unified canvas toolbar is stowed, workspace groups and selection, remote, retro and memory configuration, retained speech receipts/audio, and the latest harness scan per machine. |
| Provider API key    | macOS Keychain                                                 | One credential entry per desktop profile.                                                                                                                                                                                                                                                           |
| Remote credentials  | macOS Keychain                                                 | Connection tokens keyed by hub ID, in the desktop profile's credential entry.                                                                                                                                                                                                                       |
| CLI discovery       | `~/.config/irudd-scope/desktop.json`                           | Versioned loopback endpoint and publishing token, mode `0600`.                                                                                                                                                                                                                                      |
| Hub settings        | `~/.local/share/irudd-scope/hub/hub.db` on the remote          | Hub identity, listener configuration, credential hashes, pairing expiry, remote update status, memory configuration, buffered publication bytes/metadata, and recently observed artifact metadata.                                                                                                  |
| Memory clone        | `~/.local/share/irudd-scope/memory/NAME` on macOS and Linux    | The user's git working copy of their personal irudd-okf repository. GitHub holds the shared copy.                                                                                                                                                                                                   |

Windows 11 x64 uses an independent profile with these defaults:

| Data                                      | Windows location                           |
| ----------------------------------------- | ------------------------------------------ |
| Artifact library                          | `%APPDATA%\irudd-scope\artifacts\scope.db` |
| Desktop preferences                       | `%APPDATA%\irudd-scope\desktop.db`         |
| Provider, remote, and pairing credentials | DPAPI-encrypted record in `desktop.db`     |
| CLI discovery                             | `%LOCALAPPDATA%\irudd-scope\desktop.json`  |
| Memory clone                              | `%LOCALAPPDATA%\irudd-scope\memory\NAME`   |

The `windows-credentials` preference row stores a version 1 document containing
only encrypted base64 ciphertext. Electron's `safeStorage` protects it with
Windows DPAPI for the current Windows account. Credential decryption and use
stay in desktop main. Encryption or decryption failure reports an error; it
never falls back to plaintext. This optional preference row does not change
the desktop database schema version. Mac and Windows profiles are independent;
Scope does not migrate or share them between platforms.

On Unix, Scope creates database directories with mode `0700` and database files
with mode `0600`. Windows uses the current user's profile directories and
their Windows access permissions. Treat the whole profile and discovery file as private. Explicit
imports and downloads use files; ordinary storage uses SQLite.

Certificate-signed Mac installations access the existing Keychain entry through
the bundled **Scope Credentials** helper. The service name, profile account,
and credential JSON remain compatible with direct Keychain access. Approving
the helper changes access permission, not the stored provider key or remote
tokens. Changing the executable that accesses this entry may require another
Keychain approval.

Closing an individual tab moves it to Trashcan and retains its content and state.
The Sketchpad stores one `tab_drafts` row with Excalidraw's local serialization
and its zoom and pan. That serialization omits deleted elements and images no
element uses, so removed images leave storage on the next save. An empty canvas
has no row: deleting every element removes it, and Reset canvas removes it when
its ten-second undo window ends, the person leaves the tab, or Scope quits. SQLite reuses
the freed pages; the file shrinks during regular maintenance. A draft over
32 MiB is not saved and the Sketchpad shows an error.
Quitting Scope, closing its last window, updating, and restarting preserve tabs
that remain open. Pending edits flush before application shutdown.

Every publication commits a queued tab before accepting content or metadata.
Tab-owned records reference that tab in `scope.db`. Tabs store a permanence
flag, last-visible timestamp, and nullable trash timestamp. The trash timestamp
takes precedence over permanence. Restoring clears it, keeps the previous
permanence, and resets visibility time. Tab documents also retain an optional
`hidden` field. Closing a permanent tab sets it and moves the tab to the end of
the saved order. Hidden tabs remain in the workspace and preserve drafts, but
cannot be selected until reopened. Existing documents without `hidden` remain
visible. Built-in plugin categories always retain permanence, cannot change
type, and cannot move to Trashcan or expire. Reopening uses the saved tab UUID
and state rather than creating another tab for the same built-in type.
Late workspace saves cannot clear trash
or recreate deleted rows. Draft saves can preserve a write already in progress
when a tab moves to Trashcan, but cannot insert a deleted tab.

Temporary tabs become trash after 24 hours outside the visible tab strip; the
selected fullscreen tab counts as visible. Hidden and minimized windows do not
refresh visibility. Checks run after startup and every minute while the renderer
is running, after pending saves flush. A failed flush defers cleanup. Trash gets
seven days from the actual transition, including after a long absence. Permanent
tabs never expire while active. Returning a permanent tab to temporary starts a
fresh 24 hours. Sleep or a stopped app delays collection until Scope runs again.

Trash retains artifact names, bytes, drafts, conversation, and saved viewport.
Agent writes to trash fail and require restoration in Scope. Artifact read and
list APIs include trash. Emptying Trashcan deletes all confirmed entries,
including entries hidden by a search. Entries restored since confirmation
survive. Deletion removes the tab, metadata, references, and drafts in one
transaction. A crash leaves either the retained records or complete deletion.
Shared bytes remain while any tab references them. Workspace selection and
groups remain separate application preferences. HTML's unsaved in-page state
survives tab switches while mounted, but is not persisted through trash or restart.

## Reclaiming disk space

Uploads and unsuccessful updates retain content references for fifteen minutes
after upload. This covers the gap before metadata publication, including content
shared with another tab that closes in the meantime. An abandoned publication's
queued tab expires after its staging references expire. Successful publications
open automatically, including after restart, without a fixed tab count limit.
Permanent deletion removes tab-owned content. Upload cleanup runs at startup,
during shrink, and at one-minute maintenance checks. A shrink receipt reports bytes
still protected by staging; it does not claim those bytes were reclaimed.

Editor saves replace content and metadata in one transaction. Replaced editor
snapshots are released immediately. External uploads still receive their
fifteen-minute staging protection, including an initial native-file import or
an upload that shares bytes with an editor snapshot.

Canvas image blobs (such as screenshots pasted into Notebook cards, up to 16 MiB each)
are stored content-addressed in `blobs`, linked to their tab in `tab_blobs`, and tracked
per card in `canvas_blobs` (schema version 27). Removing an image deletes its card record
while keeping its blob readable as long as an undo step in `canvas_history` still references
it; once unreferenced by both current card content and history past a five-minute staging
window (or when the card or tab is permanently deleted), maintenance reclaims the
`canvas_blobs`, `tab_blobs`, and unused `blobs` rows.

Automatic shrinking applies independently to `scope.db`, `desktop.db`, and a
paired hub's `hub.db`. A database is eligible when its main file plus WAL is
strictly above 100,000,000 bytes and at least 24 hours have passed since its last
successful shrink. A database without a recorded success is due when large
enough. Startup, system resume, and one-minute checks re-evaluate eligibility.
Skipped checks and failures do not advance the successful timestamp. A manual
success does. Filesystem allocation is measured separately in receipts.

```sh
irudd-scope delete ARTIFACT_ID --timeout-ms 120000
irudd-scope shrink --timeout-ms 120000
irudd-scope hub shrink --timeout-ms 120000
```

`delete` is idempotent and returns `{ "id": "ARTIFACT_ID", "deleted": true }`,
or `deleted: false` when already absent. It removes every tab referencing the
artifact. `shrink` reaches both desktop databases through the normal discovered
endpoint, including a paired hub. `hub shrink` reaches only the local hub and
works with the desktop disconnected. A stateless forwarding hub has no database.

Manual shrink bypasses size and interval gates. SQLite VACUUM runs in a separate
process, with bounded lock waits, a deadline, and checkpoint result checks.
Writes may wait or report busy while their database is being vacuumed; the
desktop and relay event loops continue running. SQLite may require twice the original
database size in temporary space. Insufficient space, busy databases, and
interrupted work return deferred or failed receipts without replacing the
database. See [SQLite VACUUM](https://www.sqlite.org/lang_vacuum.html) and
[checkpoint behavior](https://www.sqlite.org/wal.html).

Receipts identify each database, main-file and WAL bytes before and after,
allocated bytes, duration, completion status, last successful time, and any
reason or deferred staging bytes. Requested work that does not complete exits
nonzero. Recording the receipt can leave a few WAL pages after the shrink.
A caller disconnect does not replay the operation; maintenance continues
up to its supplied deadline, bounded at ten minutes. Inspect the latest receipt
with `irudd-scope shrink --status` or `irudd-scope hub shrink --status` before
retrying. If a database lock prevents saving a receipt, that result is available
in the running process until restart. A process interruption before recording
success leaves the database eligible for retry.

## Backup and restore

Remote records share `desktop.db` with other preferences. Their tokens stay in
Keychain on macOS or in the DPAPI-encrypted Windows credential record. Removing
a remote revokes the credential on the hub before removing the desktop's saved
record and token. If the hub is unavailable,
the record stays disconnected so removal can be retried. Linux desktop
development keeps connection tokens in memory; after restart, re-pair using
`irudd-scope hub unpair` and `irudd-scope pair` on the remote.

The hub uses the same private discovery format as local desktop publishing,
with its own publishing token. Do not share one discovery file between a hub
and a desktop on the same host. Set `SCOPE_CONNECTION_FILE` to separate paths.
Hub state includes undelivered publication bytes and metadata. CLI publications
persist there even when the desktop is connected; delivery failures retain them
until delivery, discard, or expiry. Back up its
database and discovery file together if you need to retain pairings and
pending publications. The paired hub retains at most 50 entries including
incomplete uploads, with at most 32 MiB content each. Full queues reject new
entries. Expiry is fixed at 48 hours from reservation, and retries do not
extend it. Cleanup runs at startup, on queue access, and every three seconds
while the hub runs. A stopped hub cleans up when restarted. Delivery, explicit
discard, expiry, and unpairing delete the queued row and bytes. Deletion is
logical, not secure erasure; SQLite maintenance reclaims freed pages and
backups can retain expired content. A lost delivery acknowledgement is
reconciled against the desktop before retrying; conflicts retain the queued
content and an error for inspection. Never restore an old hub backup against
a different desktop pairing. Installation builds and skill files
contain program code and live separately from this state. The desktop installers
bundle skills with each app build. Migrated skills CLI copies, including
local edits, remain in `skill-backups/` under the desktop installation directory;
these backups are not artifact or preference storage.

Remote build metadata records its commit and installation paths alongside the
bundled code. The hub's SQLite update record retains the target commit, phase,
and failure message across restarts. Updating the remote tools does not replace
its database or discovery file. The updater retains the previous build for
startup recovery. This restores program files, not the hub database.

Quit Scope before copying `scope.db` and `desktop.db`, or use SQLite's online
backup API for each database. Copying only a database file while Scope runs
can omit committed data in its WAL file. Restore both databases with Scope
closed. Mac provider keys stay in Keychain and are not part of these backups.
Windows backups include the encrypted credential record in `desktop.db`.
Restoring it requires the original Windows account's DPAPI access. A database
copy alone does not transfer credentials to another account or computer.

The discovery file is needed by local publishers. Keep a private copy if you
need to preserve the publishing token. Deleting it with Scope closed causes
the next launch to generate a new token; remote callers must then use that
token. The library and preferences remain intact.

## Supported data imports

Scope reads artifact schema version 27, desktop schema version 8, and hub schema
version 4. It rejects
newer schema versions. Back up the complete data directories before an upgrade
when you need the option to return to an older desktop.

Hub schema 4 adds a bounded cache of recently observed artifact metadata
alongside buffered publication storage, preserving existing configuration,
pairing hashes, and pending publications. Saved metadata expires after 48 hours
and is cleared on unpairing. Older hubs reject schema 4; restore a
pre-upgrade backup to downgrade. The relay protocol remains compatible
with older Macs. Older clients do not opt into offline buffering and keep
returning an outage error.

Artifact schema 5 adds retention columns to the tab table. Existing tabs keep
their IDs, order, names, and drafts and begin as temporary with a fresh visibility
timestamp. Schema 4 introduced the unique index for optional tab names. Older
builds reject schema 5; restore a pre-upgrade backup to downgrade.

Scope no longer has diagram tabs. On startup it permanently deletes saved tabs of
type `diagram`, including hidden and trashed ones, with their artifacts and
drafts, in one transaction. Other `.excalidraw` artifacts open as downloadable
files. The legacy `diagram_drafts` table in `desktop.db` is no longer read or
created; an existing table is left in place. A paired hub may keep metadata for
a deleted diagram for up to 48 hours; an offline update to that ID fails on
delivery and stays visible in `hub queue`.

For an artifact directory containing a database and a `blobs/` directory,
Scope verifies hashes, sizes, and referenced content before importing bytes
into SQLite in one transaction. It removes verified content files after
commit. Missing or corrupt content stops migration and retains the database
and files. To move such a library, stop every process using it, copy the
complete directory, and set `SCOPE_DATA_DIR` to the copy. Do not merge it with
a nonempty library or run two stores against it.

Settings JSON versions 1 and 2 import into `desktop.db`. A saved diagram
generation preference is ignored. Existing Keychain keys are
retained. Encrypted provider keys in legacy JSON require macOS secure storage
and migrate directly to Keychain on the first shared-key operation.
Startup imports ordinary preferences without accessing credentials. The legacy
JSON remains until its key has migrated, including across restarts and failed
access attempts. It is removed only after the replacement is saved. Obsolete
connection settings are discarded.
Existing artifact-ID tab lists first acquire stable tab and group UUIDs in
`desktop.db`. On startup, Scope imports saved open tabs into
`scope.db`, then removes the old workspace document from `desktop.db`. Workspace views use version 3. Order, selection, groups,
non-tab preferences, and unknown open plugin records survive. Artifacts referenced
only by old closed history are deleted; an artifact still referenced by an open
tab survives. Other existing library items receive queued tabs.

The import records completion in `scope.db` in the same transaction as the
imported records. If startup stops before the old desktop records are removed,
the next startup finishes removing them without importing twice or restoring a
deleted tab. Both databases must be backed up together before an upgrade.
Clients must use the tab-first publication protocol; upgrade desktop, CLI, and
hub together. CLI publication commands retain their syntax.

These import paths support existing data. New writes use the stores listed
above. Restore the complete backup before using a desktop that cannot read
the upgraded schema.

## Folder tabs

A Folder tab stores only its tab record in `scope.db`: the machine ID,
canonical folder path, expanded folders, filter text, ignored-files setting,
selected file, the lines an agent marked in it, and a change counter.
`folder select` writes the selected file, its marked lines, and expanded
folders into this record. The `folder_tabs` table keys each tab by
machine and path and is removed with the tab. Scope stores no file bytes or
file lists in `scope.db`, `desktop.db`, or `hub.db`. The filter's path list,
content search results, and previews stay in memory only and end with the tab's
view. Dropped and saved files stream between the two machines without being
stored; only a staged `.scope-partial-*` file exists at the destination while a
copy runs. Restored tabs show the
folder's current contents. Trashing a Folder tab keeps only its record.

Versioned folder operations retain a bounded `folder-operations-v1` journal
in the filesystem host's existing SQLite database: a desktop `preferences` row
for local files, or a hub `settings` row for remote files. Adding this optional
row preserves existing databases and their schema versions. It contains hashed
caller/request identity, a command fingerprint, expiry and outcome, never file
bytes or plaintext credentials. Host writes serialize the entire read/update
sequence; desktop preference writes also use the store's existing queue.

The journal retains at most 4096 outcomes for 48 hours from each request ID's
embedded timestamp. New admission prunes expired outcomes and durably advances
a time floor in the same document. Database shrinking preserves this ordinary
row and its floor. Expired IDs are rejected after restart and clock rollback.
A full journal rejects new operations instead of discarding unexpired receipts.

Intent is saved before filesystem changes and completion before the reply.
Interrupted intents remain unresolved without replay. A process crash can leave
hidden `.scope-partial-*` files; matching file bytes alone are not proof of a
completed operation. Resolve uncertain outcomes by status lookup and inspection,
not by automatically issuing another write. Removing the database or restoring
an older backup also removes its newer operation evidence; clients must treat
missing status as uncertain. Folder files remain authoritative on their original
filesystem and are not replicated into SQLite.

## Harness scans

The desktop's `harness_scans` table in `desktop.db` keeps the latest harness
scan for each machine: one row per machine key (`local`, and later
`remote:ID`) with a JSON document that SQLite checks with
`json_valid` and a 262,144-byte limit. The document is the scan that
`irudd-scope harnesses read` returns, including `scannedAt`. It holds names,
versions, sign-in state, folder sizes and instruction file fingerprints; it
never holds tokens, keys, MCP commands, URLs, headers or environment values,
account emails or names, or instruction text. The scanner shortens long lists
so a scan fits the limit and marks them `truncated`; a document over the limit
is never saved.

The table is created with `CREATE TABLE IF NOT EXISTS` and does not change the
desktop database schema version, so older Scope versions open the database and
ignore it. A saved scan that no longer validates is ignored and replaced by the
next scan. The desktop scans at every start, so deleting the table or its rows
loses nothing that a scan cannot rebuild. Scope never writes in the harness
folders it reads.

## Speech requests

The desktop-main `voice/` module owns `voice_requests` in `desktop.db`. Each row
contains a caller request ID, a versioned SHA-256 of normalized narration and speech settings,
expiration time, validated JSON receipt, and optional WAV bytes. Narration itself
is not retained. The receipt retains OpenRouter's generation ID when returned.
Credentials use the desktop credential store: Keychain on macOS, DPAPI-encrypted
SQLite on Windows, and process memory on Linux or explicit session overrides.

New payload hashes have a `v2:` prefix and include the effective Aoede voice
and conversational instructions when callers omit settings. Existing unprefixed
Kore hashes still match their original requests for recovery without generation.
No table migration is required. Receipts now accept Aoede and Leda as well as
Kore; a desktop that only accepts Kore cannot open those new receipts. Restore
a backup from before generating with the added voices when downgrading to it.

Requests, receipts, and audio expire 24 hours after submission. Scope has no
retained request count limit or separate database byte quota. Provider responses and downloads are bounded to
16 MiB each. Expired rows are deleted on startup, submission, and once a minute
while running. The normal desktop database maintenance reclaims deleted bytes;
expiry is logical deletion, not secure erasure. Backups can retain expired data.
Audio and receipt files written by the CLI are explicit agent exports.

Completed requests survive restart. A saved generating request becomes
`interrupted` at startup, preserving its ID and known generation metadata without
resubmitting to OpenRouter. A crash after provider acceptance can leave the charge
unknown and the audio unavailable. Scope never automatically regenerates.
Schema version 7 adds the table and the optional, default-off
`voiceGenerationEnabled` setting without changing existing preference fields.
Older desktops reject this newer database; restore a compatible backup to downgrade.

## App AI model settings and spend ledger

Desktop schema version 8 adds `app_ai_spend` in `desktop.db` (keyed by autoincrement `id`
and indexed by `(day_utc, tab_id)`) to record each dispatched OpenRouter step's UTC day,
owning app tab UUID, run ID, resolved model ID, optional OpenRouter generation ID, dollar
cost (actual billed cost, or a conservative remaining per-run cap charge when a step is
aborted, errors, overflows, or lacks billing data), token counts, and timestamp. Daily
spend totals survive desktop restarts and are not cleared when an app tab is trashed or
deleted so global daily spend caps remain accurate. On desktop startup, Scope deletes
`app_ai_spend` rows older than 90 UTC days; normal SQLite maintenance reclaims the freed
pages. Global app AI settings (`enabled`, `fast`/`smart` role model IDs, and `dailyCapUsd`)
live in the `app-models` preference row in `desktop.db` (default off). Per-app opt-in
grants (including `ai` and `web-search`), per-run and per-app daily spend caps, optional
host role overrides, and host-owned `external-links` policy (`policy` and `allowedDomains`)
live in `app_capabilities.config` in `scope.db`. Web search result caches for `web_search`
paging and detail lookup stay in main-process memory only (bounded per-tab LRU, 10-minute
TTL) and are never persisted. Older desktops reject desktop schema version 8;
restore a compatible backup to downgrade.

## Plans

Structured plans store their versioned JSON in the artifact/blob tables. The
document holds the current proposal, the IDs of done items and evidence. Each
evidence record stores a fingerprint of its check's expectation, conditions, method
and kind; a changed check makes that evidence stale. Publication may store a settled
copy instead of the uploaded bytes when it drops progress for removed or changed items.

The `canvas-toolbar` preference row in `desktop.db` holds whether the unified
canvas toolbar is stowed into its right-edge brass end-cap, as
`{ "stowed": boolean }`. No row means expanded. It is one row shared across
every board, card and canvas. Older builds ignore it, an unreadable row falls
back to expanded, and any legacy `canvas-card-toolbar` row from earlier builds
is left untouched for compatibility.

The `canvas-chat-panel` preference row in `desktop.db` holds the card chat
sidebar's `{ "width": …, "hidden": … }` layout, shared across every card and
canvas. No row means 360 pixels and visible. Older builds ignore it, and an
unreadable row falls back to the defaults.

The card chat switch is the `card-chat` preference row. The program, model,
reasoning level and speed chosen for card chat are the `card-chat-program`
row, with the model's and speed's display names so the chat header can show
them. Older builds ignore that row. A row this build can't read, such as one a
newer Scope wrote, counts as no choice, so chat uses the first installed
program with its own defaults.

Artifact schema 20 adds `canvas_chat`, one row per card chat with the program,
its Claude session or Codex thread ID, whether a turn was running, that turn's
ID and changes so Undo turn works after a restart, and the items the panel
shows, and `canvas_chat_folders`, the card IDs (or `app-<tabId>` keys for standalone app tabs) whose working folder this Scope
made under `<OS temp>/scope-card-chats/`. Each folder name adds a short hash of
the data folder, so another profile's copy of the same card uses its own. A chat row goes away with its card's row. Scope
removes a folder only once its card can no longer come back, and never touches
folders it did not record. It changes no existing rows. Older builds reject
schema 20.

Artifact schema 25 rebuilds `canvas_cards`, `canvas_history`, and `canvas_requests` to reference `live_tabs(id) ON DELETE CASCADE` instead of `canvas_boards(tab_id)`, drops synthetic `canvas_boards` rows belonging to `app` tabs, and stores each standalone app tab's single prototype card at fixed `card_id = "app"` (omitting `cardId` from saved `AppTabState` JSON and requiring no `canvas_boards` row). All existing Canvas boards, cards, history, and request receipts are preserved without data loss, and deleting an app tab from `live_tabs` cascades directly across its card, history, request receipts, IDs, chat, and `app_*` tables. Older builds reject schema 25; restore a complete pre-upgrade backup to downgrade.

Artifact schema 19 adds the canvas tables: `canvas_boards` (each canvas's board
of card frames), `canvas_cards` (each card's content), `canvas_history` (undo
steps), `canvas_requests` (each change's receipt for 30 days, so a retried
request gets its first answer even after its undo step is trimmed) and
`canvas_ids` (the card and record IDs Scope has handed out and which board or
card each one names, so none is reused). It changes no existing rows. Every canvas row
goes away with its tab, so a canvas in Trashcan keeps everything and emptying
Trashcan removes it. Older builds reject schema 19. Restore a complete
pre-upgrade backup to downgrade.

Artifact schema 18 converts every stored format version 1 plan to version 2 and
advances its revision. It removes full copies of earlier proposals (bases),
agreements and `removedRecordIds`. Evidence is kept only when the check it was
recorded against reads the same as the current check. No item starts done. Tabs and
their saved reading state stay. Desktops and CLIs that know only version 1 reject the
converted plans, and older builds reject schema 18. Back up both databases before
upgrading if the removed records matter; restore that backup to downgrade. A version 1
publication queued in a hub before the upgrade fails on delivery and stays in
`hub queue` until discarded or expired.

Artifact schema 16 converts legacy HTML plans to ordinary HTML, preserving bytes, artifact
IDs, names, titles, permanence, tab order, hidden/trashed state and saved workspace
fields. Conversion is idempotent and also reconciles imported legacy workspaces.
Late HTML publishers create ordinary HTML; structured plans reject HTML downgrades.
Older desktops reject schema 16. Restore a complete pre-upgrade backup to downgrade.
Use the matching desktop and CLI for JSON plans. `plan content` exports authored
HTML to a new file and refuses overwrite.

Schema version 15 removes the plan history and feedback tables that earlier
builds kept: `plan_state`, `plan_revisions`, `plan_images`, `plan_records`,
`plan_receipts` and `plan_drafts`. Old plan versions, comments, screenshots,
feedback rounds, agent responses, approvals and unfinished comment drafts are
deleted. Each plan's current HTML and tab stay. The tables go during the
upgrade; the old HTML and screenshot bytes are deleted by the next maintenance
check, which runs at startup, and disk space is returned by the next shrink.
Older builds reject schema 15. Back up the complete databases before upgrading
if the old feedback matters; restore that backup to downgrade.

## Pull request inbox data

Artifact schema 7 adds tab-owned repository state, current open PR records, and
mutation receipts to `scope.db`. It preserves existing artifacts and workspace state. Older builds reject this schema. Restore a complete
pre-upgrade backup to downgrade.

GitHub facts, local notes and snoozes, inspection and review baselines, and
current agent assessments persist independently of the authored HTML revision.
Inbox tabs are built-in: closing hides the tab and keeps this data, and the tab
cannot move to Trashcan. Deleting the inbox artifact removes the data through
foreign-key cascades. A successful complete sync removes PRs no longer
open and their associated local records and receipts. Failed or partial syncs
keep the cached list. Scope retains no closed PR archive or earlier PR snapshots.
When a complete sync observes a different commit for the same PR, it clears a
snooze that has wake-on-new-commit enabled and increments the snooze version.
Ordinary snoozes and updates on the same commit remain unchanged. The commit
comparison uses the snooze's captured commit and the latest saved local state
inside the inventory transaction, so notes and review baselines stay intact
and an older Undo cannot restore a cleared snooze over newer state.
Startup turns an interrupted saved refresh into an error with a retry action,
preserving the cache and last successful sync time.

Local mutation receipts retain request IDs and payload hashes for the owning
PR's lifetime, or the tab lifetime for repository configuration. Identical
retries do not repeat the write; changed payloads under the same ID conflict.
Every command except a name lookup pins the saved tab UUID, so a command for a
deleted tab cannot modify a new tab that reuses its name. Exported command and
snapshot files are explicit copies and are not Scope's persistent store.

Artifact schema 9 adds the inbox-owned JSON `appState` value and its version
to `pull_requests_state`. Existing inboxes start with an empty object at
version 0 and retain their repository, PRs, local values, and receipts. State
mutations use tab-owned receipts and persist separately from the HTML revision.
Complete syncs and PR removal preserve it. Deleting the inbox cascades through
its owning row and receipts. Older builds reject
schema 9. Restore a complete pre-upgrade backup to downgrade.

Artifact schema 10 adds `pull_requests_pr_state`, keyed by inbox tab UUID and
PR node ID. Existing root state and PR records are preserved. Each PR starts
with an empty object at version 0 and gains a row on its first write. Per-PR
state has no storage byte quota; the root inbox object retains its 32 KiB limit.
It survives commit changes, HTML updates, restart, and closing the tab.
A complete sync removing a PR deletes its state through the current PR's
foreign key, and deleting the inbox removes all its PR state. Mutation
receipts follow the same PR lifetime. Older builds reject schema 10; restore
a complete pre-upgrade backup to downgrade.

Artifact schema 13 makes every inbox tab a permanent `pull-requests` tab. Saved
tab documents with another type switch to `pull-requests`. An inbox that was in
Trashcan leaves it as a closed tab at the end of the drawer, keeping its
repository, PRs, notes, and state. Older builds reject schema 13; restore a
complete pre-upgrade backup to downgrade.

## GitHub workspace data

Artifact schema 21 adds `github_workspace_state`, `github_workspace_milestones`,
`github_workspace_issues`, `github_workspace_prs`, `github_workspace_node_state`,
`github_workspace_transitions`, and `github_workspace_receipts` in `scope.db`,
keyed by `live_tabs(id)` (`ON DELETE CASCADE`) for permanent `github-workspace`
artifact tabs and for `app` tabs with the `github-workspace` capability enabled.
For standalone `github-workspace` tabs, synced GitHub facts, board items, local
notes, snoozes, review baselines, agent assessments, transitions, and versioned
app and per-node JSON state survive restarts and HTML revisions. For `app` tabs,
the person's host-owned repository and optional Project v2 board binding lives
in `app_capabilities.config` and backs the tab's `github_workspace_*` fact rows
without requiring an `artifacts` row; app-owned local state (notes, snoozes,
triage tags) lives in the app's `app_vfs_*` tables. Deleting the owning tab
cascades removal of all GitHub workspace records for that tab. On-demand PR
diffs, files, reviews, and issue detail timelines stay in main-process memory
and are not persisted. Older builds reject schema 21; restore a complete
pre-upgrade backup to downgrade.

## App capabilities and activity ledger

Artifact schema 22 adds `app_capabilities` (keyed by `(tab_id, capability)` with
`enabled`, JSON `config`, and `updated_at`) and `app_capability_log` (recording
`created_at`, `actor`, `capability`, `method`, sanitized/bounded JSON `args`,
`duration_ms`, `status`, `detail`, and optional `cause_id`) in `scope.db`. Both
tables reference `live_tabs(id) ON DELETE CASCADE`, so trashed app tabs retain
their grants and activity log until Trashcan is emptied or expires. Each tab's
log is ring-buffered to its newest 1,000 entries on write. Offscreen prototype
runs (thumbnails, `read_prototype`, `inspect_prototype`) never register frames
with main and never write to `app_capability_log`. Older builds reject schema 22;
restore a complete pre-upgrade backup to downgrade.

## App virtual filesystem

Artifact schema 23 added per-app SQLite VFS tables in `scope.db`, and artifact schema 26
upgrades them to volume-keyed storage: `app_vfs_state` (tab-wide monotonic `next_content_id`
and `next_revision_id` allocators), `app_vfs_volumes` (per-volume `next_entry_id`, `seq`,
and optional JSON `metadata` keyed by `(tab_id, volume_id)` for `"live"`, persistent
`"staging"`, ephemeral `"migrate:<runId>"` and `"smoke:<runId>"`, and read-only
`"checkpoint:<checkpointId>"`), `app_vfs_entries` (files and folders keyed by
`(tab_id, volume_id, id)` referencing `app_vfs_volumes(tab_id, volume_id) ON DELETE CASCADE`
with unique live sibling names per volume), `app_vfs_contents` (immutable content metadata
and SHA-256 shared across all volumes of a tab), `app_vfs_chunks` (1 MiB `BLOB` chunks
supporting partial range reads), and `app_vfs_revisions` (append-only live entry history with
explicit `author` attribution). All six tables reference `live_tabs(id) ON DELETE CASCADE`,
so trashed app tabs retain their volumes and files until Trashcan is emptied or expires, and
Empty Trashcan displays the live VFS file count (`volume_id = 'live'`) alongside trashed apps
before cascading deletion. Per-file size is capped at 16 MiB, per-volume retained content at
128 MiB, live entries at 50,000 per volume, and batched `apply` payloads at 32 MiB.
`app_vfs_revisions` and soft-delete retention apply only to `volume_id = 'live'`; non-live
volumes (`staging`, `migrate:*`, `smoke:*`) delete entries directly without revision rows or
soft deletes and reclaim unreferenced content immediately. Overwriting a live file or
hard-deleting an overwritten target clears superseded revision content links and reclaims
unreferenced content and chunks immediately while retaining the revision audit trail. Soft
deletes keep the 10 newest delete revisions per tab; pruning deletes expired entry rows and
reclaims unreferenced content and chunks while retaining revision audit rows with `content_id`
and `replaced_id` cleared.

## App migrations and paired checkpoints

Artifact schema 24 added `app_data_state` (host-owned per-tab `data_version`, last matched
code snapshot recorded atomically on matching card commits and backfilled at startup, and
timestamp; never writable by app scripts) and `app_checkpoints` (paired code revision and VFS
summary snapshots with bounded retention of the 5 newest checkpoints per tab). Artifact schema
26 drops the separate `app_checkpoint_entries` table (migrating any existing checkpoint rows
into `"checkpoint:<id>"` volumes in `app_vfs_volumes` / `app_vfs_entries` during upgrade) so
checkpoints store their file trees as read-only SQLite volumes sharing immutable
`app_vfs_contents` rows directly. Single-table blob garbage collection retains any
`app_vfs_contents` row still referenced by `app_vfs_entries` (across all volumes of that tab)
or `app_vfs_revisions`, reclaiming chunks automatically when older checkpoints prune, when a
person deletes a checkpoint or discards a staging volume, when ephemeral migration volumes are
removed, or when a trashed app tab is permanently deleted. Because the 128 MiB storage cap is
enforced per `(tab_id, volume_id)`, checkpoints and sibling volumes do not consume live quota.
Deterministic migrations zero-copy clone `"live"` into `"migrate:<runId>"`, run migration
steps over main-validated SQLite volume IPC, smoke-boot against a throwaway zero-copy
`"smoke:<runId>"` clone, and delete both ephemeral volumes on completion or failure; leftover
`"migrate:*"` and `"smoke:*"` volumes from a prior crash are deleted and garbage-collected on
startup. AI-assisted staging copies zero-copy clone `"live"` into the persistent `"staging"`
volume with base metadata in `app_vfs_volumes.metadata`, surviving desktop restarts until
applied or discarded. Both deterministic migrations and staging applications capture
`app_data_state.data_version` and live `app_vfs_volumes.seq` when cloning live files, verify
neither moved before committing the paired checkpoint volume, zero-copy live swap, and
`data_version` update in one SQLite transaction, and fail on conflict rather than overwriting
newer live writes. Checkpoint rollback zero-copy clones `"checkpoint:<id>"` back into
`"live"` (leaving the checkpoint volume intact) and commits a new `canvas_cards` revision
restoring the checkpointed code content in one transaction; reverting to the last matched code
snapshot restores the saved `canvas_cards` content matching live `data_version` and clears any
stale `"staging"` volume without mutating live VFS data. Both atomic volume commits and checkpoint restores replace the tab's
`"live"` entries, clear Recently Deleted soft-deleted entries and stale `"staging"` volumes,
and clear `content_id` and `replaced_id` links on prior `app_vfs_revisions` rows so
unreferenced blobs are reclaimed while preserving the revision audit trail. Older builds
reject schema 26; restore a complete pre-upgrade backup to downgrade.

## Retained external publication records

Artifact schema 8 retains the `publications` table and its referenced HTML bytes
for compatibility with existing profiles. These records are inactive. Scope has
no external publication controls, commands, or API and does not resume saved
operations. Remote artifacts and Sites remain with their provider.

Artifact updates and storage maintenance preserve these records and their bytes.
Closing or trashing a tab retains them until permanent deletion of the owning
tab removes them. Include `scope.db` in backups to preserve the stored records.
Older builds that support only schema 7 reject these databases; restore a
complete pre-upgrade backup to use those builds.

## Retro reports and tracking

Schema 11 adds retrospective report and tracking tables without removing
existing data. Desktop builds that support only schema 10 or earlier reject
this database after upgrade; restore a complete pre-upgrade backup to use an
older build.

Schema 12 expands initialization modes to include `from-date`, preserving all
existing initialization rows and cutoffs. Builds supporting only schema 11 reject
the upgraded database; restore a complete pre-upgrade backup to downgrade.

Retro review records belong to their tab in `scope.db`: normalized session
inventory, findings, decisions, notes, requests, applied outcomes and authored
JSON state. Native transcripts remain on their source hosts. Reports may
contain short evidence excerpts and metrics with their methods and coverage.

Separate source/runtime records persist audited native session IDs, first-use
initialization, Start now and historical cutoffs and recorded retro-agent identities. They
have no foreign key to a report tab. Finishing writes the final review status
and successful tracking updates in one local transaction. Unavailable sources
and unfinished retros do not commit reviewed-session markers or initialization.
Publishing a report records its explicit retro-agent exclusion even if the
retro never finishes. Whole audited sessions remain skipped after resumption.

History opens the tab's retained final HTML and decisions. Closing a permanent
retro preserves it. Trash follows normal retention; deleting its content
removes its history entry without removing tracking or source preferences.
There is no hidden second report copy. Finished report content and review
state are immutable.

Source names, SSH aliases, runtime roots, canonical origin inclusion choices,
and optional memory destinations are desktop preferences in `desktop.db`.
They contain no SSH credentials. Back up both desktop databases to retain
configuration and tracking. Restoring an older backup can repeat a review.
Tracking is owned by one Scope desktop and is not replicated through paired hubs.

## Memory library

The `memory` preference row in `desktop.db` retains the enablement switch,
optional local bundle root, optional `OWNER/NAME` repository and Git sync switch,
and each machine's last observed personal bundle location. Existing rows retain
their fields and default to their previous repository sync behavior. A
`librarian-memory-recovery` preference preserves the original memory settings
before Librarian initializes. Local bundle locations need no Git or remote.
Scope never deletes or migrates their files when connecting or disabling memory.

The `librarian` preference stores the selected view and full dreaming run queue,
completed history, evidence and weekly reminder dates. `librarian_receipts`
stores a request ID, payload hash and bounded response in one transaction with
the state for agent commands and human decisions; view navigation stores none.
Session capabilities remain in process memory; neither receipts nor payload
hashes restore authority after restart. An active persisted run becomes
interrupted at startup and requires an explicit user-requested resume.

The `librarian` preference also keeps each Librarian view's place: Browse
filters and page, the shared selected memory, the back trail, the result page
beside the reader, filter facets and the Connections, Stages and Activity
settings. Older builds reject a document with these fields and quit at startup;
restore a complete pre-upgrade backup to downgrade.

Librarian retains the memory built-in tab identity. Version 1 tab state migrates
to version 2 with the original document and recovered draft kept together in
`scope.db`. A tab becomes version 3 when it first saves its views' scroll
positions; older builds then show an error inside the Librarian tab. The draft remains inspectable and copyable even with memory disabled
or its old repository disconnected. Other tabs, groups, preferences and saved
selection retain their existing contracts.

irudd-okf owns portable Markdown, bundle identity and immutable proposal/review
history in the selected folder. Scope stores workflow and human decisions,
then delegates revision and source validation to the CLI. Rejection and undo
use the file engine's contracts. Failed decisions retain displayed content;
there is no renderer localStorage or persistent filesystem cache.

Optional clones live under `%LOCALAPPDATA%\irudd-scope\memory` on Windows,
`~/.local/share/irudd-scope/memory/` on macOS and Linux, or `SCOPE_MEMORY_DIR`.
Portable OKF manifests and review history sync with Markdown. Runtime files
under `.irudd-okf/` and `.okf-*.tmp` stay local. Scope holds the OKF writer lock
during Git changes. Unknown locks or unfinished rebases remain for explicit
recovery. Turning memory or Git sync off leaves bundle files and repository
history intact. CLI request files are private, temporary and removed afterward.

## Prompt library

`scope.db` stores one current prompt workspace, independently revised library
items, original PNG/JPEG/WebP image bytes, and mutation receipts in the
`prompt_state`, `prompt_items`, `prompt_images`, and `prompt_receipts` tables.
Schema initialization is additive and preserves existing artifacts. Prompt rows
are independent of artifact tabs and remain when a viewer closes. Item deletion
removes its image reference and detaches current selections in one transaction,
preserving copied workspace text. Unreferenced prompt image bytes are removed.
Reset clears only the current workspace. Library edits never rewrite its text.
Retained successful creation receipts reserve item IDs after deletion, so an old
revision cannot update a replacement under the same ID. New items need new UUIDs.

Include `scope.db` in the existing backup procedure. Older Scope versions that
cannot read schema 14 reject this database; restore a matching backup before
downgrading. Example images are at most 8 MiB and 4096 pixels per dimension;
accepted formats are PNG, JPEG and WebP. Bytes stay original in SQLite.

`irudd-scope prompts export --output NEW_FILE.zip` writes a versioned,
library-only ZIP from one consistent database snapshot. Its manifest, library
records, structure definitions and referenced images exclude the current
workspace and all other Scope content. Separately authored example-scene
metadata belongs to its library item. Export refuses an existing output path
and libraries above the 128 MiB export bound. There is no ZIP import.

## Workspace layout

The `workspace_layout` preference in `desktop.db` holds tab groups, the selected
tab and an optional ordered list of tab UUIDs. Layouts without the list restore
their previous order; the next workspace save records it. New tabs append after
saved entries. Plan tabs keep an optional `basisScrollY` reading position, which
defaults to zero.

## Removed tab sharing between desktops

Earlier builds could share tabs with a paired desktop. Upgrading removes what that
feature stored. In `scope.db` it drops the `guest_operations` table, the
`guest_tab_version` and `guest_artifact_version` triggers and the `guest_clock`
lifecycle row, and keeps schema version 17. The `live_tabs.guest_version` column
stays unused so an older desktop can still open the database. In `desktop.db` it
drops `guest_tabs`, `guest_catalogs`, `guest_recovery` and `guest_folder_routes`,
deletes the `guest-device`, `guest-peers`, `guest-settings` and
`guest-catalog-version` preferences, and recreates an older `harness_scans` table
that accepted `guest:` machine keys. Shared tab references, their reading
positions and any unsent input saved for another desktop are discarded.

Protected credential reads discard retired pairing fields, including `guestPairs`,
before strictly validating retained provider keys and hub tokens. Reading leaves
protected bytes unchanged. The next successful credential update writes retained
fields only. Invalid retained credentials still fail explicitly.
