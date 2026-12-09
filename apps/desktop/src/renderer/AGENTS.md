# Desktop UI

`tokens.css` owns shared visual values. `style.css` maps them to component roles
and lays out the desktop. Its Tailwind source scan covers all of `src/`,
including plugin and workspace views. Reuse `components/ui/` controls (local shadcn wrappers over `@ui-sdk/react`) and
`primitives/` (custom `@ui-sdk/core` primitives for floating windows, tab dock,
unified canvas surfaces/items/connectors, and virtualized flat-row trees). When
adding or modifying UI controls or custom behaviors, load the `ui-sdk` skill and
consult `apps/desktop/node_modules/@ui-sdk/react/docs/llms.txt` before reaching
for hand-rolled event or focus code. Keep arbitrary palette values out of
components. `fonts/` and `textures/` hold the bundled typefaces and metal
textures the tokens name; the interface requests no fonts from the network. The
look, its materials and which class to use for what are in
[the design system](../../../../docs/design/system.md). `style.css` names the
surfaces that take ink or bone lettering; add `fm-light` or `fm-dark` to markup
that puts controls on the other side. Sketchpad drawing colors are separate from
the controls.

Write fast jsdom tests in `tests/ui/` (`vp run test:ui`) with
`@testing-library/react`, `@ui-sdk/core/testing`, and `createAgent` for new
controls, primitives, and wiring; keep Electron/IPC/iframe journeys in `tests/`.
Never wrap `<Select>` in an HTML `<label>` (use `<Field><FieldLabel>`), and keep
destructive actions annotated with `data-agent-confirm`.

Call named operations on `window.scope`. Use type-only imports for main-owned
contracts; do not bundle main-process code into the renderer. Persist drafts
and preferences through the desktop API, with visible retry on failed writes.

Workspace layout, search, and saved tabs belong to `../workspace/`. Content
views belong to `../plugins/`; library subscriptions and loading belong to
`../library/`. This directory owns renderer startup, shared controls, settings,
and theme tokens. Read the relevant area's instructions when changing a flow.

Inspect the changed flow in real Electron with synthetic data. Verify keyboard
access and the affected failure states at 1920×1080 and 1440×900.
