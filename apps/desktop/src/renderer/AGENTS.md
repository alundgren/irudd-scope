# Desktop UI

`tokens.css` owns shared visual values. `style.css` maps them to component roles
and lays out the desktop. Its Tailwind source scan covers all of `src/`,
including plugin and workspace views. Reuse `components/ui/` controls. Keep arbitrary
palette values out of components. `fonts/` and `textures/` hold the bundled
typefaces and metal textures the tokens name; the interface requests no fonts
from the network. The look, its materials and which class to use for what are
in [the design system](../../../../docs/design/system.md). `style.css` names the
surfaces that take ink or bone lettering; add `fm-light` or `fm-dark` to markup
that puts controls on the other side. Sketchpad drawing colors are separate
from the controls.

Call named operations on `window.scope`. Use type-only imports for main-owned
contracts; do not bundle main-process code into the renderer. Persist drafts
and preferences through the desktop API, with visible retry on failed writes.

Workspace layout, search, and saved tabs belong to `../workspace/`. Content
views belong to `../plugins/`; library subscriptions and loading belong to
`../library/`. This directory owns renderer startup, shared controls, settings,
and theme tokens. Read the relevant area's instructions when changing a flow.

Inspect the changed flow in real Electron with synthetic data. Verify keyboard
access and the affected failure states at 1920×1080 and 1440×900.
