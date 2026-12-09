# Folder tabs

> - **Job:** Product decisions for Folder tabs: the tree, filter, search, preview, editing and file transfer.
> - **Read when:** You change anything in a Folder tab or how one opens.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Steering ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Look at the file an agent points to. Find a file by path or content. Make a small
edit or move a file across machines.

## Decisions

### Opening and identity

- **Only agents open Folder tabs.** No Open folder button, menu item or drop target. A new tab
  arrives unread at the end of the strip and selects itself only when nothing is selected.
  Reopening marks it unread, renames it if the agent passes a title, and returns a closed or
  trashed tab to the end without changing selection. _Why:_ the strip and menus stay
  unchanged. _2026-12-06_
- **A remote's tab carries the machine's name on label tape after the title,** and the tape
  shortens before the title does. The tooltip lists title, machine (This Mac, This PC or the
  remote's name) and full path. The drawer row leads with the folder tile; its second line is
  the folder name, then the tape for remotes. _2026-12-06_
- **`folder select` reveals a file every time,** opening folders down to it and scrolling it
  into view. With `--lines` the preview marks those lines, centred when they fit. The tab is
  marked unread and selection does not change. A file outside the folder fails in the agent's
  shell and changes nothing. _2026-12-06_

### Tree, filter and search

- **A toolbar on the bench shows the machine tag for remotes, the full path, Show ignored
  files and Copy path.** _2026-12-06_
- **Folders before files, each by name; only visible rows render.** `.git` is always hidden.
  Ignored files are hidden by default and italic when shown. Links pointing outside the folder
  show a link icon and do not open. _2026-12-06_
- **Changes on disk appear without losing scroll, expanded folders or selection.** A deleted
  selected file stays, struck through and tagged Deleted. _2026-12-06_
- **States are stated in words:** `This folder no longer exists` with path and Close;
  `NAME is offline` with no cached files; `Update Scope on NAME to view this folder`; slower
  live updates when a Linux machine runs out of file watches. _2026-12-06_
- **Files and Search are a `.fm-choice` pair above the tree; switching keeps both.**
  _2026-12-06_
- **The filter matches any part of the path, in any letter case,** survives restart, and never
  changes the saved expanded folders. It shows at most 10,000 files and says so; above 200,000
  paths it asks the folder's machine. When it would hide a revealed file, the tree shows all
  files and says `Showing all files so NAME is visible.` with Filter again. _2026-12-06_
- **Search reads file contents on the folder's machine.** It skips binary files and files over
  1 MiB, follows Show ignored files, stops at 1,000 matches with a note, and has Cancel. A new
  query cancels the previous one. Clicking a match selects the file and scrolls to the line.
  _2026-12-06_

### Preview and editing

- **The preview sits beside the tree and uses the published-file viewers.** Its expand button
  hides the tree and toolbar; the same button or Escape outside a text field brings them back.
  _2026-12-06_
- **Text has line numbers and code is coloured by file name;** files over 2 MiB and lines over
  2,000 characters stay plain, and text over 2 MiB shows its first 2 MiB with a note. Markdown
  and HTML have a Source button. HTML previews run like published HTML. _2026-12-06_
- **Text, Markdown and HTML up to 2 MiB can be edited,** locally and on remotes. Save or
  Ctrl+S (Command-S) writes to the folder's machine, keeping line endings and byte order mark.
  Done becomes Discard while there are unsaved changes. _2026-12-06_
- **A newer file is never replaced silently.** If the file changes while edited, the editor
  keeps the text and offers Reload and discard my changes or Overwrite with my changes; Save
  stays off until one is chosen. _2026-12-06_
- **Unsaved text lives only in the open tab** and the tree tags the file Edited. Moving the tab
  to Trashcan or quitting with unsaved changes is refused with a note naming the files.
  _2026-12-06_

### Transfer

- **Dropping files from Finder or Explorer copies them to the folder's machine;** originals
  stay. The folder under the pointer is outlined. `.git` is never copied. _2026-12-06_
- **An existing name asks `NAME already exists in FOLDER`** with Replace, Keep both and Cancel,
  plus Apply to all for several. Keep both adds a number. Cancel stops the whole drop before
  anything is written. _2026-12-06_
- **Saves and drops show a lead-screw progress row with Cancel above the tree.** A cancelled or
  failed transfer leaves no partial file, and a failure stays until dismissed. _2026-12-06_
- **The context menu offers Save to computer…, Copy path and, for local folders, Reveal in
  Finder or Show in Explorer.** _2026-12-06_

## Left out

- **Rename, delete and new file.** Agents and the file manager do those; the tab is for
  looking and small fixes.
- **Cached files for offline remotes.** Showing stale files as current would mislead.
- **A designed layout for narrow windows.** Under 720 px the preview drops below the tree and
  nothing else adapts.
