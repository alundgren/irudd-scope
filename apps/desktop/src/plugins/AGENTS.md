# Built-in tab plugins

Each plugin directory owns its views, state contracts, and optional main-process
handlers. Add entries to `registry.ts`, `registry.renderer.ts`, and, when needed,
`registry.main.ts`. The image, Markdown, HTML, and text viewers live in
`../renderer/file-views.tsx` so published files and Folder tab previews share
them; plugins pass bytes, a kind, a media type, and a title.

- Import shared contracts, library operations, and renderer controls directly.
  Plugins must not import another plugin's implementation, and non-plugin
  desktop areas must not import from a plugin directory directly. Only
  registries compose plugins and expose shared plugin contracts/views. Lint
  enforces both directions.
- Keep state contracts free of React, Electron, storage, and provider imports.
  Renderer entries import renderer code; main entries import main code.
- Use `TabContext.events` for communication with sibling tabs. Define the
  event contract in `events.ts`, describe domain activity, and let the host
  attach tab and group IDs. Subscriptions need cleanup. Events are transient;
  load current data when opening a tab.
- Main handlers use the validated IPC registration supplied by the host.
  Keep credentials and database connections in main. Durable state goes
  through desktop persistence, with validation and a migration when it changes.
- Reuse `../renderer/components/ui/` and `../renderer/tokens.css`.
  Preserve mounted views during navigation, and flush edits before quitting.
  Plugin contracts declare their lifecycle category: `category: "builtin"` for
  single-instance workspace controls (`prompts`, `memory`, `harnesses`,
  `sessions`, `sketchpad`), `category: "app"` for always-permanent
  multi-instance apps (`app`, `github-workspace`, `pull-requests`), or omitted
  for document/artifact tabs (`file`, `folder`, `plan`, `retro`, `canvas`, with
  `permanentOnCreate: true` on `canvas`). Closing permanent or built-in tabs
  saves their drafts and hides them while keeping their views mounted.
  Temporary close and explicit trash actions on trashable tabs (including
  app-category tabs) flush edits before removing the view. Removal cancels
  pending work; hiding retains it unless the plugin requires saving before
  leaving.

Test a plugin through real Electron with synthetic content. Shared lifecycle,
group isolation, and storage behavior also have focused tests in `tests/`.
