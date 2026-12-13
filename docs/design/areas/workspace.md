# Workspace

> - **Job:** Product decisions for the window frame: tab strip, drawer, Trashcan, retention, the search dialog, fullscreen and how artifacts are shown.
> - **Read when:** You change anything in the strip, drawer, search dialog, fullscreen controls or tab lifecycle.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Inspecting for the strip and artifact; Returning for the drawer and Trashcan
([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** See the selected artifact at full size. Notice arrivals without losing place. Find,
keep, trash and recover tabs.

## Decisions

### Frame

- **The artifact gets the window.** One strip holds the drawer button, tabs and Search. Everything else lives in the search dialog or the artifact's own controls.
  Prose has a reading width; images, HTML and drawings use the whole well. _Why:_ the artifact
  is why the window is open.
- **The work area is plain.** No texture or ornament around the artifact.
  _Why:_ the frame must not compete with authored content.
- **Published HTML is trusted and unstyled by Scope.** Scripts, external resources, forms and
  links run without a prompt or sandbox. HTTP(S) links and popups open in the default browser;
  in-page anchors, downloads and frame-targeted forms stay. _Why:_ agents publish working
  prototypes.

### Tabs

- **The strip shows as many tabs as fit at a readable width; the rest stay in the drawer.**
  The selected tab stays visible when the window narrows or publications arrive. No count
  limit. _Why:_ titles must stay recognisable.
- **The strip is as low as its lettering allows, and a tab has one height and one width in
  every state.** Default, hover, pressed, selected and dragged differ in light only. The places
  for the unread dot, the bolt and Close are always there. _Why:_ the strip is on screen all
  day, so what it gives up goes to the artifact; and a title that shifts as the pointer
  arrives, or a plate that grows when selected, looks broken.
- **The selected tab is a black-iron plate lettered in bone** that reaches down to the work.
  _Why:_ on a light strip a dark plate identifies the selected tab at a glance, and yellow is
  kept for the primary action.
- **Unread is a small flat blue dot before the title.** It stays until the tab is selected.
  _Why:_ arrivals should be noticed once, not nag.
- **Arrivals never steal selection.** The first arrival selects itself only when nothing is
  selected; later arrivals and revisions keep the selection and show the dot.
- **Content loads on first selection and stays mounted** through tab switches, hiding,
  fullscreen and dialogs, keeping reading position and page state.
- **Permanence is a bolt.** An outline hex bolt appears on hover, focus and the selected tab;
  a filled bolt stays visible on permanent tabs. Its tooltip is "Keep permanently". The
  drawer shows the same control beside each title. New tabs are temporary; plans, canvases and
  retros start permanent. Toggling never reorders. Turning it off starts a fresh one-day
  allowance. _Why:_ bolted down against the sweep fits the material; the words stay plain.
- **Always-permanent tabs show a lock and no bolt.** Singleton workspace-control tabs
  (Librarian, Prompts, Sketchpad, Harnesses, Agent sessions) are always permanent and excluded
  from the drawer; Close, Delete and dropping on Trashcan hide them, and they never enter
  Trashcan. Multi-instance always-permanent tabs (PR inboxes, GitHub workspaces and apps) also show
  a lock and no bolt: Close hides them to the drawer, while Delete, dropping on Trashcan and
  Move to Trashcan move them to the 7-day Trashcan and stop background sync or chat while trashed.
- **Drag reorders in strip and drawer through one saved order.** An ink insertion line marks
  the drop. Holding a dragged tab over the drawer
  button opens the drawer; dropping on Trashcan trashes it. A focused title takes Alt+arrows to
  reorder and Delete to trash.

### Closing and retention

- **Close means different things by retention.** Close, Ctrl+W or Command-W moves a temporary
  tab to Trashcan. For a permanent tab it hides the tab from the strip, moves it to the end of
  the saved order, keeps it mounted, and selects a neighbour; closing a background tab keeps
  the selection. Hidden tabs stay hidden after
  restart and reopen from the drawer with the same UUID and position. Closing the last visible
  tab leaves no selection.
- **Temporary tabs move to Trashcan after 24 hours outside the visible strip.** The selected
  artifact counts as visible in fullscreen; a minimised or hidden window does not refresh
  visibility. Scope checks at startup and every minute, after flushing saves.
- **Trashcan keeps tabs for seven days,** counted from when the tab is actually moved, then
  deletes them. It sorts newest first and shows remaining time. Agent updates never restore a
  trashed tab or refresh its clock.
- **Trashing preserves everything:** content, names, drafts, conversations and viewport.
  Restore returns the same tab to the right end, selects it, keeps its permanence and restarts
  the one-day allowance.
- **Empty Trashcan is an interlock.** It expands inline with a hazard edge and says how many tabs
  it deletes, along with counts of any local-only data (apps, canvases, local notes and snoozes) in
  those trashed tabs. Sliding the brass knob to the end enables a separate red Empty Trashcan button. It covers the whole
  Trashcan even when search hides entries, focuses the slider on opening, and resets on Cancel,
  close, or any change to the contents. _Why:_ two deliberate movements for the one bulk
  action that cannot be undone, and trigger and confirm share one verb.
- **Failures stay visible.** A failed save or retention action leaves an error and a retry,
  and the tab stays where it was.
- **Quitting, updating and restarting keep active and trashed tabs.** Closing the last window
  quits after pending saves; there is no tray or background mode.

### Drawer

- **Order of contents:** search over title, name and kind; All, Permanent, Temporary as
  interlocked pushbuttons; then active tabs in saved strip order. The drawer is available even
  when every tab fits or none remain.
- **The drawer button and Search sit at the two ends of the strip.** The drawer button holds the drawer symbol and the count of active tabs, including
  those outside the strip and excluding Trashcan and the built-in tabs that search opens;
  the unread dot shows when an unread tab is off the strip. Search holds the magnifier, with
  its shortcut in the tooltip and the unread dot when an unread artifact has no open tab. _Why:_ space in
  the strip belongs to titles.
- **The drawer is a putty cabinet lettered in ink.** Each row leads with a tile in its kind's
  colour, and the selected row is a black-iron plate. _Why:_ a
  light cabinet with a coloured lead per kind reads at a glance.
- **Trashcan is a quiet text action in the drawer footer, without a count.** Trashed tabs
  appear only there. _Why:_ recovery is infrequent.
- **The drawer rolls out over the work and lands against its stop;** it does not push the
  artifact aside. _Why:_ the artifact must not reflow while someone looks for a tab.

### Search dialog

- **Search (Ctrl+K, Command-K) opens a light dialog over the work.** It opens with the
  workspace controls (Librarian, Prompts, New canvas, New app, Sketchpad, Harnesses, Agent sessions,
  Settings and Fullscreen) and a separate current-tab area holding the title, Download,
  Artifact details, app mode switching (Edit app or Use app), App capabilities and Open/Close Console, the permanence action (omitted for always-permanent tabs) and Move to
  Trashcan, or Close tab for a singleton workspace tab. Unavailable actions are omitted.
- **Results appear only after typing:** artifacts, tools and specific settings. Plans and PR
  inboxes have no manual creation controls; agents create them.

### Fullscreen and window

- **Fullscreen hides the frame and keeps the artifact mounted.** Ctrl+Shift+F or
  Command-Shift-F toggles it from anywhere, including card chat and a UI prototype. A small
  exit control sits top right, clear of editor toolbars; its frame can be dragged or moved with
  arrow keys, Shift for larger steps and Home to reset, saved per tab.
- **HTML, plans and PR inboxes offer View, Present and Back to tabs.** Present adds a larger
  pointer with a short trail. Escape closes a dialog or editor interaction first, then steps
  Present to View, then leaves fullscreen. Scope never takes Escape from an editable field or a
  page that handles it.
- **Ctrl+, or Command-, opens Settings** in any mode.
- **macOS starts maximised with one draggable strip and hidden native buttons; Windows keeps
  its native title bar.** Windows and Linux hide the menu bar until Alt is pressed.
- **The empty workspace shows existing artifacts or an example publication command,** with
  no creation buttons.

## Left out

- **Per-row trash buttons, a heading over the active tabs, repeated status icons.** The Returning persona
  scans titles; Delete, drag and the search dialog already trash.
- **A group indicator.** Group membership is plumbing.
- **Tab previews on hover.** The artifact is one click away and stays mounted.
- **Light or dark variants of the frame.** One look ([system.md](../system.md#standing-decisions)).
