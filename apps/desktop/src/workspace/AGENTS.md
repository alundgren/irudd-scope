# Workspace host

`contract.ts` owns tabs, groups, and saved workspace validation. A tab UUID is
independent of its content ID. Every open tab references a saved
group UUID; the owner reference does not depend on an open tab.

`use-workspace.ts` owns opening, selection, closing, groups, and state
updates. `workspace.tsx` composes navigation, library search, and registered
plugin tools. `tab-host.tsx` mounts registered views, contains tab errors, and
supplies `TabContext` (including `setTabCommands` so active views contribute
typed commands to the Current tab section of Cmd+K without plugin special-casing
or window custom events). Keep views mounted through tab switches, focus, and
dialogs.

`events.ts` routes validated events to other open tabs in the same group and
to host subscribers. Derive membership from the workspace, clean up closed
tab subscriptions, and isolate listener failures. The main-process bridge
validates the saved sender and group. Events are not persisted or replayed.

`persistence.ts` flushes pending writes before the window closes. Closing a
temporary tab flushes saves and moves it to Trashcan. Closing a permanent tab
hides it from the strip, moves it to the end of the saved workspace order, and
selects another visible tab when available. Hidden tabs stay mounted and reopen
from the drawer with their saved UUID and position. Built-in tabs (`category: "builtin"`:
`memory`, `prompts`, `sketchpad`, `harnesses`, `sessions`) are single-instance,
always permanent, excluded from the drawer, and close by hiding; they cannot
enter Trashcan. App-category tabs (`category: "app"`: `pull-requests`,
`github-workspace`, `app`) are multi-instance and always permanent: they close
by hiding to the drawer and can move to Trashcan through explicit trash actions.
Explicit trash actions flush saves for all trashable temporary and permanent
tabs. Failed saves or trash writes keep the tab visible for retry.
`retention.ts` owns desktop retention contracts (including `RetentionSnapshot`
and its `TrashSummary`); `use-tab-retention.ts` reports visibility and requests
cleanup after saves. Permanent deletion removes tab content atomically. Late saves only update existing tabs. Preserve open
IDs, order, selection, groups, and unavailable plugin records in migrations.

Test workspace behavior through real Electron, including keyboard
navigation and close/restart with drafts.
