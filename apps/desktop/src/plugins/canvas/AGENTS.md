# Canvas plugin

A canvas tab is a board of cards. Each card has a type, such as `boxes`, a
frame on the board and its own content. The board changes only frames, titles
and stacking order; a card's editor changes only that card's content.

- Main is the only writer. Views send changes as `put`, `set` and `del` ops
  with the version they read; `library/canvas-store.ts` applies them in one
  transaction, records the undo step and answers retries from the request
  receipt. Never write canvas rows anywhere else.
- Board and card content are maps from ID to record, never lists. Order uses
  fractional keys from `../../canvas-records/order.ts`. Main makes every ID; a change names new
  records with `$` names.
- Undo is per person or agent and per scope (the board, or one card). An undo
  leaves alone fields someone changed after the undone step. Camera and the
  open card are tab state, not history.
- A card type lives in `cards/<type>/`. Its `contract.ts` holds the record
  rules and limits without React or Electron, so main and views share it.
  Never rename a stored card type. Its editor, board picture and chat image
  are registered in `cards/views.ts`. A type whose board picture is captured
  offscreen registers how in `cards/registry.ts`; `thumbnails.ts` in main
  runs it from the saved card and keeps the result in memory. The chat image draws with the editor's
  own components, so the agent sees what the person sees. An editor holds a gesture's records as a draft and sends
  one change when the gesture ends; new records use IDs from main's reserved
  pool so they show at once.
- `../../prototype/ui-sdk/` is the ui-sdk browser bundle that sandboxed
  prototype frames load from `scope://ui-sdk/`: `web.js` registers every
  `<ui-*>` element, `core.js` re-exports the behaviors and `runtime.js` holds
  the prototype helpers and the `postMessage` bridge the host drives. The
  desktop build makes all three in one build so they share a single
  `@ui-sdk/core`; the agent sees only elements registered through that
  instance. The build also copies the version-matched component docs to
  `dist/ui-sdk-docs/`, which `../../prototype/catalog.ts` reads for the
  `read_ui_sdk_docs` card tool.
- A `prototype` card stores named screen, style, script and data records and
  at most one meta record. Shared prototype contracts, HTML assembly, tools,
  offscreen runs, ui-sdk runtime/catalog, frame constants, and frame reporting
  live in `../../prototype/`, shared record contracts, card-type contracts, and
  change helpers in `../../canvas-records/`, and card chat in `../../card-chat/`,
  so `plugins/canvas/` and `plugins/app/` share them without importing each other. `assemble.ts` turns
  records into one HTML document without React or Electron, so the editor,
  standalone apps, offscreen capture and export share it. Its import map points
  `@ui-sdk/core`, `@ui-sdk/web` and `@scope/prototype` at the bundle, so saved
  scripts never name a `scope://` URL. Every mounted prototype or app frame
  passes a per-mount `channel` nonce validated on `postMessage` in both
  directions.
- A prototype frame gets `sandbox="allow-scripts allow-forms"` and a `csp`
  attribute whose sources name `scope://ui-sdk` and never `scope://app`;
  both come from `../../prototype/frame.ts`, which the editor, standalone apps,
  and the offscreen runs in `../../prototype/run.ts` share. The
  `scope` scheme cannot tell which frame asked for a file, so that policy is
  what keeps a prototype from reading the application's renderer files.
- A `notebook` card stores page, block and image records. What a page says is
  its block records: one per paragraph, heading, list item, code block, divider
  or image, each naming its page and its `order` on it. No record holds
  Markdown or HTML. `cards/notebook/blocks.ts` reads a page's blocks and works
  out the ops that save them, without React or Electron; the editor, the tree
  view, search and the card tools all go through it, so agents read and write
  the same blocks the person edits.
- The Notebook page editor in `cards/notebook/editor/` has four parts that
  stay apart. `lines.ts` and `commands.ts` are the page as data and the edits
  on it. `editor.ts` is a ui-sdk primitive that holds the selection and open
  menus and reports every edit as one `value` change with a reason.
  `binding.ts` is the only code that knows the page is a `contentEditable`
  element: it turns browser events into edits and puts the selection back.
  `surface.tsx` and `menus.tsx` draw the state and never read text back from
  the page. Copy and cut put plain text on the system clipboard; the copied
  lines stay in the card, so pasting them back keeps formatting and images.
- The tab type is `canvas`. Never use `diagram`: startup deletes old diagram
  tabs. Canvases start permanent.
- Card chat lives in `../../card-chat/` (see `../../card-chat/AGENTS.md` for
  its preload isolation and harness rules). Each card type registers its tools
  in `cards/registry.ts` (such as `cards/boxes/tools.ts` and
  `../../prototype/tools.ts`), naming its own read, edit, and extra tools there.

Test through real Electron with synthetic canvases, through the board UI and
`window.scope` canvas operations.
