# Canvases

> - **Job:** Product decisions for canvases: the board, card editors, UI prototype cards and card chat.
> - **Read when:** You change the board, a card type, the card editor or card chat.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Making ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Arrange cards on a board. Draw a boxes diagram. Talk to an agent about a canvas or one card.

## Decisions

### Board

- **Search offers New canvas;** each opens a separate permanent tab named Untitled canvas. The
  name field starts the board toolbar.
- **The board and card contents are borrowed surfaces.** The board is the gridded green mat; the
  unified right-edge toolbar uses Scope's compact tool controls. _Why:_ drawings are the person's
  content.
- **The board toolbar holds name, Add card, Undo, Redo, selection actions (Open card and, for a
  single prototype card, Promote to App labelled; Bring to front, Send to back and Delete card as
  icon buttons), and zoom, Fit and Arrange.** A new card appears in the middle of the view,
  selected.
- **Navigation works like a design tool:** two-finger scroll pans, wheel scrolls, Shift+wheel
  goes sideways, pinch or Ctrl/Command+scroll zooms at the pointer, Space+drag and middle
  button pan. Zoom stays between 5% and 400%. The camera is saved with the tab and never enters
  undo.
- **Snapping within 6 screen pixels** of another card's edge or centre, with a guide line;
  Ctrl or Command turns it off. Arrange lays cards out in reading order with 40-unit gaps as
  one undo step.
- **Each finished gesture is one undo step, and undo covers only the person's own steps.**
  When undo leaves a card alone because it changed since, a notice names the card.
- **Cards show a read-only picture of their content, scaled to fit.** Under about 80 screen
  pixels only the title shows.

### Card editor

- **The board, boxes editor, notebook tree view and UI prototype editor share one single-row
  telescoping toolbar** docked at bottom right, mated flush to a full-height solid brass end-cap
  against the right edge (or the left face of the Card chat divider when chat is open). Clicking or
  horizontally dragging the brass end-cap stows or reveals the toolbar; it starts expanded and its
  open or stowed state persists across boards, cards and restarts.
- **Boxes cards:** drag on empty space draws a box; Section makes the next drag a section.
  Boxes snap to a 20-unit grid. Dragging from an edge strip connects boxes or creates a
  connected box. Its unified toolbar holds Board, the title, the card's own Undo and Redo, Section,
  a compact Delete selected icon button, and zoom and Fit. Deleting offers Undo for six seconds.
- **UI prototype cards run live in a sandboxed frame** and are not edited by hand, so their
  unified toolbar omits the title and hand-edit Undo and Redo. Tools: Board, Promote to App, Screen
  (when more than one), Viewport (Fit, Desktop 1280×800, Mobile 390×844), an error count shown only
  after an uncaught error, and zoom and Fit. If an uncaught error arrives while the toolbar is
  stowed, the toolbar opens automatically so the error indicator stays visible.
- **Fit viewport mode stays responsive full-bleed at 100%,** filling the card area; pan and zoom
  activate in Desktop 1280×800, Mobile 390×844, or whenever zoomed away from 100%.
- **Plain wheel over a live prototype frame scrolls inside the prototype,** while
  Ctrl/Command+wheel, Ctrl/Command+±/0, Space+drag, and middle-button drag drive the canvas
  camera.
- **Notebook cards (Tree view):** Open on a zoomable left-to-right tidy tree sharing the unified
  bottom-right stowable toolbar (Board, title, card Undo and Redo, Search, and zoom and Fit).
  Pressing Ctrl/Command+F opens a stowed toolbar to focus Search. Nodes adapt across three zoom
  tiers: Bird's-eye (below 38%: large title, child count, prominent image thumbnail strip), Skim
  (38% to 82%: title, heading chips, excerpt or matched snippet, image thumbnails), and
  Read-in-place (82% and above: full formatted prose and inline images in fixed-envelope scrollable
  cards). Plain wheel scrolls inside a hovered Read-in-place card while Ctrl/Command+wheel,
  Space+drag and middle-button drag drive the tree camera. Each tree card header carries one Open
  action. Search dims non-matching pages and uses brass (`--fm-brass-hi`) for match borders,
  ancestor connector trails and collapsed-branch hit badges, with warm paper highlights
  (`--fm-paper-shade` and `--fm-brass-lo`) on `<mark>` text.
- **Notebook cards (Open page view):** Always editable directly with no Read/Edit toggle. Opening a
  page hides the bottom-right dock, displays a full-width 40 px brushed-aluminium header (Tree,
  collapsible Pages toggle via Ctrl/Command+\, centered 1.8 px formatting controls, Undo and Redo,
  and quiet `Esc · Tree`), and shifts the top-right Card chat latch below the header. A collapsible
  putty Pages cabinet supports adding top-level pages and subpages, deleting the open page together
  with its subpages (a notice offers Undo for six seconds, and the last page cannot be deleted),
  dragging within the list to reorder or reparent,
  and dragging a page onto the document sheet to drop an atomic clickable page-link chip at the
  insertion caret. Pasting an image with Ctrl/Command+V inserts it directly inline at the caret.
- **Escape goes back one step at a time:** typing or a drag, then View or Present to Edit, then
  editor to board, then fullscreen. A notebook steps from lightbox or popovers, to Open page to
  Tree, to clearing Tree search, to Tree to Board. A prototype card keeps Escape for its own
  dialogs; Board returns.

### Card chat

- **Off until its lever in Settings is on, or until an external T3 Code agent pairs with the
  canvas board, card, or app.** A card editor shows the top-right brass latch in a cast-iron
  pocket (flush against the right edge when chat is closed, or against the left face of the chat
  divider when open) whenever local Card chat is on or an agent is paired; the board shows the
  latch only when a T3 Code agent is paired with the canvas board. Clicking or horizontally
  dragging the latch opens and hides the resizable column on its right: 360 px by default, 260
  to 720, arrow keys to adjust and Home to reset. Width and visibility persist across canvases,
  cards, and restarts.
- **A board-paired agent follows into unpaired cards.** When a T3 Code agent is paired with a
  canvas board, opening any card without its own pairing keeps the board's chat open beside it
  (taking precedence over local Card chat, and stopping hidden local turns on that canvas when
  the board pairs) and shares the open card's identity with each message. A card with its own
  paired agent shows its own chat instead.
- **Hiding the column never stops a running turn.** Closing the card's editor stops a local
  harness turn, ending with "Stopped", while keeping a paired T3 Code session attached until
  unpaired or its tab is removed; switching tabs never stops a turn. Paired sessions stay in
  memory only; after a restart the board chat hides until an agent pairs again, when its saved
  conversation returns. A turn cut off by quitting ends with "Interrupted when Scope quit" and
  does not continue by itself.
- **The conversation shows** the person's messages on the right, replies as Markdown without
  raw HTML, one line per tool call, a card per approval request with Allow and Deny, and a card
  at the end of each turn. A turn that changed a card or canvas offers Undo turn (rolling back
  all card and board edits from that turn together while keeping later edits the person made).
- **Card tools never ask for approval,** since they only read docs or touch the open card.
  What the agent changes lights up in the editor for a few seconds.
- **The header has no menus.** One muted line names what runs, such as
  "Codex · GPT-6.1 Terra · high · fast", "T3 Code · Auth subagent", or
  "T3 Code · Canvas · Auth subagent", and the plan once known.
  When paired with a T3 Code agent, one quiet Unpair icon button sits beside Hide chat
  (labelled "Unpair from this canvas" for a board pairing and guarded against accidental
  double-clicks across a target switch).
- **Enter sends, Shift+Enter starts a new line, Stop replaces Send during a turn.** When chat
  can't start, the reason shows above the message box.

## Left out

- **Shift+number shortcuts.** They collide with typing.
- **Model menus in the chat header.** Settings holds them once for every card.
- **Hand editing of prototype cards.** The agent edits; the person steers.
- **Notebook image filters, contact sheets, Read/Edit mode toggles, and third-party WYSIWYG
  editors.** Skimming the tree surfaces images directly; open pages are always editable through
  Scope's own schema-driven editor.
