# Desktop UI

`tokens.css` owns shared visual values. `style.css` maps them to component roles
and lays out the desktop. Its Tailwind source scan covers all of `src/`,
including plugin and workspace views. Reuse `components/ui/` controls. Keep arbitrary
palette values out of components. `fonts/` and `textures/` hold the bundled
typefaces and metal textures the tokens name; the interface requests no fonts
from the network. Scope has one look and no color scheme setting: aluminium for
the tab strip and floating tool plates, putty for the drawer and dialog heads,
cast iron for dialog bodies, notices and cards, a green cutting mat for the
canvas and a calmer bench green for tool views. `style.css` names the surfaces
that take ink or bone lettering; add `fm-light` or `fm-dark` to markup that puts
controls on the other side. In tool views on bench green, `fm-tabs` marks
buttons that switch what the view shows and `fm-choice` marks buttons that pick
one option for a list; keep the two apart. Primary yellow belongs on dark iron only. Artifact
pages that set no colors of their own are dark. Sketchpad drawing colors are
separate from the controls.

`storybook/` is Settings → Debug → Storybook: specimens of the real controls
with invented content. A story renders the real component or its real classes,
never saves, deletes or asks main for anything, and holds pointer and keyboard
states with `Hold` instead of restyling them. Shared control chapters live
here; the workspace contributes the strip and drawer chapters and composes the
list in `../workspace/story-chapters.ts`; a plugin contributes its own through
`stories` on its registry entry. When a control gains a state, add it to its
chapter.

Call named operations on `window.scope`. Use type-only imports for main-owned
contracts; do not bundle main-process code into the renderer. Persist drafts
and preferences through the desktop API, with visible retry on failed writes.

Workspace layout, search, and saved tabs belong to `../workspace/`. Content
views belong to `../plugins/`; library subscriptions and loading belong to
`../library/`. This directory owns renderer startup, shared controls, settings,
and theme tokens. Read the relevant area's instructions when changing a flow.

Inspect the changed flow in real Electron with synthetic data. Verify keyboard
access and the affected narrow-window and failure states.
