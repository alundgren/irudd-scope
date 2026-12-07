# Desktop UI

`tokens.css` owns shared visual values. `style.css` maps them to component roles
and lays out the desktop. Its Tailwind source scan covers all of `src/`,
including plugin and workspace views. Reuse `components/ui/` controls. Keep arbitrary
palette values out of components. `fonts/` and `textures/` hold the bundled
typefaces and metal textures the tokens name; the interface requests no fonts
from the network. Scope's controls have one look. The appearance setting only
chooses the color scheme of artifact content that sets no colors of its own.
Artifact content and Sketchpad drawing colors are separate from the control
theme.

Call named operations on `window.scope`. Use type-only imports for main-owned
contracts; do not bundle main-process code into the renderer. Persist drafts
and preferences through the desktop API, with visible retry on failed writes.

Workspace layout, search, and saved tabs belong to `../workspace/`. Content
views belong to `../plugins/`; library subscriptions and loading belong to
`../library/`. This directory owns renderer startup, shared controls, settings,
and theme tokens. Read the relevant area's instructions when changing a flow.

Inspect the changed flow in real Electron with synthetic data. Verify keyboard
access and the affected narrow-window and failure states.
