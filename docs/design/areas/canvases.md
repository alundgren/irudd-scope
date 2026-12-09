# Canvases

> - **Job:** Product decisions for canvases: the board, card editors, UI prototype cards and card chat.
> - **Read when:** You change the board, a card type, the card editor or card chat.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Making ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Arrange cards on a board. Draw a boxes diagram. Talk to an agent about one card.

## Decisions

### Board

- **Search offers New canvas;** each opens a separate permanent tab named Untitled canvas. The
  name field starts the board toolbar. _2026-12-06_
- **The board and card contents are borrowed surfaces.** The board is the gridded green mat; toolbars
  and the zoom bar are Scope's compact tool controls. _Why:_ drawings are the person's
  content. _2026-12-06_
- **The toolbar holds name, Add card, Undo, Redo and, for a selection, Open card when it is one card, Bring to
  front, Send to back and Delete card.** A new card appears in the middle of the view, selected. _2026-12-06_
- **Navigation works like a design tool:** two-finger scroll pans, wheel scrolls, Shift+wheel
  goes sideways, pinch or Ctrl/Command+scroll zooms at the pointer, Space+drag and middle
  button pan. Zoom stays between 5% and 400%. The camera is saved with the tab and never enters
  undo. _2026-12-06_
- **Snapping within 6 screen pixels** of another card's edge or centre, with a guide line;
  Ctrl or Command turns it off. Arrange lays cards out in reading order with 40-unit gaps as
  one undo step. _2026-12-06_
- **Each finished gesture is one undo step, and undo covers only the person's own steps.**
  When undo leaves a card alone because it changed since, a notice names the card. _2026-12-06_
- **Cards show a read-only picture of their content, scaled to fit.** Under about 80 screen
  pixels only the title shows. _2026-12-06_

### Card editor

- **The editor fills the tab with one small floating toolbar** at top left: Board, the title,
  the card's own Undo and Redo, and its tools. The toolbar can be dragged or moved with arrow
  keys, Home to reset; its place is shared by every card and survives restart. _2026-12-06_
- **Boxes cards:** drag on empty space draws a box; Section makes the next drag a section.
  Boxes snap to a 20-unit grid. Dragging from an edge strip connects boxes or creates a
  connected box. Deleting offers Undo for six seconds. _2026-12-06_
- **UI prototype cards run live in a sandboxed frame** and are not edited by hand, so their
  toolbar omits the title and hand-edit Undo and Redo. Tools: Screen, Viewport (Fit, Desktop
  1280×800, Mobile 390×844), zoom, and an error count shown only after an uncaught error.
  _2026-12-06_
- **Escape goes back one step at a time:** typing or a drag, then View or Present to Edit, then
  editor to board, then fullscreen. A prototype card keeps Escape for its own dialogs; Board
  returns. _2026-12-06_

### Card chat

- **Off until its lever in Settings is on.** Then each card editor keeps a resizable column on
  its right: 360 px by default, 260 to 720, arrow keys to adjust and Home to reset. Width and
  visibility persist across cards and restarts. _2026-12-06_
- **Hiding the column never stops a running turn.** Closing the card's editor does, ending
  with "Stopped"; switching tabs does not. A turn cut off by quitting ends with "Interrupted
  when Scope quit" and does not continue by itself. _2026-12-06_
- **The conversation shows** the person's messages on the right, replies as Markdown without
  raw HTML, one line per tool call, a card per approval request with Allow and Deny, and a card
  at the end of each turn. A turn that changed the card offers Undo turn. _2026-12-06_
- **Card tools never ask for approval,** since they only read docs or touch the open card.
  What the agent changes lights up in the editor for a few seconds. _2026-12-06_
- **The header has no menus.** One muted line names what runs, such as
  "Codex · GPT-6.1 Terra · high · fast", and the plan once known. _2026-12-06_
- **Enter sends, Shift+Enter starts a new line, Stop replaces Send during a turn.** When chat
  can't start, the reason shows above the message box. _2026-12-06_

## Left out

- **Shift+number shortcuts.** They collide with typing.
- **Model menus in the chat header.** Settings holds them once for every card.
- **Hand editing of prototype cards.** The agent edits; the person steers.
