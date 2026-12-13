# App plugin

An `app` tab is a standalone, always-permanent, fixed-type interactive app backed by a single
`prototype` record card in `library/canvas-store.ts` (`ON DELETE CASCADE` from `live_tabs.id`).
Normal close (`Cmd+W` / `×`) hides it to the drawer; explicit trash actions move it to the 7-day
Trashcan, stop any active chat session, and cascade deletion of its records, history, chat rows,
and chat working folder when emptied or expired.

- `contract.ts` defines `AppTabState` (`cardId`, `mode: "edit" | "use"`, optional `viewport`),
  `appTabContract`, `CreateAppRequest`, and `PromotePrototypeRequest`.
- `main.ts` registers `scope:create-app`, `scope:promote-prototype-to-app`, and the capability
  IPC handlers backed by `../../capabilities/service.ts` and `library/app-capability-store.ts`.
- `view.tsx`, `toolbar.tsx`, `capabilities-popover.tsx`, and `frame-host.ts` import shared record
  hooks, prototype HTML assembly, sandbox/CSP constants, frame reporting, `ChatSlot`, and shared
  capability/window components from `../../canvas-records/`, `../../prototype/`, `../../card-chat/`,
  and `../../capabilities/` — never from `../canvas/`, `../github-workspace/`, or `../pull-requests/`.
- Every mounted main or floating app frame gets a fresh per-mount `channel` nonce in
  `assemblePrototypeHtml`, registers its `about:srcdoc` frame with main under a `will-frame-navigate`
  backstop, and validates `channel` on every `postMessage` in both directions.
- `meta.api` and `meta.capabilities` are requests only; actual grants live in `app_capabilities`
  and are toggled only by the person through the Edit-mode Capabilities popover (also reachable via
  `Cmd+K` → `App capabilities`). Enabling `vfs` grants the app frame `@scope/app`'s `vfs` client
  and offers `vfs_*` file tools to built-in app chat, strictly scoped to that tab's SQLite VFS.
  Enabling `github-workspace` automatically enables `external-links` and `vfs`, reveals the
  host-owned repository (`owner/name`) and optional Project v2 board configuration form in the
  Capabilities popover (never modifiable by app JS), streams read-only facts to `@scope/app`'s
  `githubWorkspace` client, offers bounded read-only `github_*` tools to built-in app chat, and
  cancels active sync immediately when revoked or trashed.
- `Escape` stays reserved for the app's own dialogs and menus and never leaves Edit mode.

Test through real Electron with synthetic apps and scripted chat, covering creation, Edit/Use
switching, promotion from Canvas, channel-nonce filtering, capability grants/denials/logging,
links and `#hash` scrolling, Option A confirmation, floating windows, VFS persistence/watch/blob
URLs/agent tools, GitHub workspace config/live watch/details/revocation/agent tools, preview
isolation, and Trashcan cascade.
