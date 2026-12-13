# App plugin

An `app` tab is a standalone, always-permanent, fixed-type interactive app backed by a single
`prototype` record card in `library/canvas-store.ts` (`ON DELETE CASCADE` from `live_tabs.id`).
Normal close (`Cmd+W` / `×`) hides it to the drawer; explicit trash actions move it to the 7-day
Trashcan, stop any active chat session, and cascade deletion of its records, history, chat rows,
and chat working folder when emptied or expired.

- `contract.ts` defines `AppTabState` (`cardId`, `mode: "edit" | "use"`, optional `viewport` and
  `screen`), `appTabContract`, `CreateAppRequest`, and `PromotePrototypeRequest`.
- `main.ts` registers `scope:create-app` and `scope:promote-prototype-to-app`, which commit
  atomically through `library/app-tab-store.ts` and `DesktopLifecycle`.
- `view.tsx` and `toolbar.tsx` import shared record hooks, prototype HTML assembly, sandbox/CSP
  constants, frame reporting, and `ChatSlot` from `../../canvas-records/`, `../../prototype/`, and
  `../../card-chat/` — never from `../canvas/`.
- Every mounted app frame gets a fresh per-mount `channel` nonce in `assemblePrototypeHtml` and
  validates it on every `postMessage` in both directions.
- `Escape` stays reserved for the app's own dialogs and menus and never leaves Edit mode.

Test through real Electron with synthetic apps and scripted chat, covering creation, Edit/Use
switching, promotion from Canvas, channel-nonce filtering, and Trashcan cascade.
