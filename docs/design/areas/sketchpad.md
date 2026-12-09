# Sketchpad

> - **Job:** Product decisions for the built-in Sketchpad.
> - **Read when:** You change the Sketchpad tab or how its drawing is saved.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Making ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Draw an idea now. Find the same drawing later.

## Decisions

- **One built-in Excalidraw canvas for the person's own ideas.** Search offers Sketchpad and
  opens the existing one or creates it once. It is permanent; closing hides it. _2026-12-06_
- **Excalidraw is a borrowed surface.** The drawing lies on a deep green mat under dark
  controls, with light strokes by default. Its controls keep their own layout and take
  Scope's iron, bone, brass and yellow through the editor's theme variables. Drawing colours
  stay as authored. _Why:_ restyling an embedded editor's markup breaks with every upgrade. _2026-12-06_
- **Agents have no command, route or guidance for it.** To get help, the person saves the
  drawing to a file and hands that to an agent. _Why:_ it is a private scratch surface.
  _2026-12-06_
- **Drawings save automatically; there is no Save button.** A failed save shows Retry. A
  drawing over 32 MiB shows an error asking to remove an image. _2026-12-06_
- **Reset canvas clears at once and offers Undo for ten seconds** in a notice: "Canvas
  cleared." Drawing something new or opening a file ends the window. When it passes, or the
  person leaves the tab or quits, the stored drawing is removed. _2026-12-06_
- **Edit, View and Present in fullscreen.** View shows only the drawing with zoom and pan;
  Present adds the audience pointer. Switching modes keeps canvas, zoom and draft. _2026-12-06_
- **The left menu holds Open, Save to current file while one is open, Save to…, Export image…, Fit to canvas, Command palette,
  Find on canvas, Library, Help, Reset canvas and the canvas background.** The editor's own help button and sidebar trigger are hidden.
  The library lasts for the session. _2026-12-06_
- **Drawing and view position survive** hiding the tab, fullscreen, navigation and restart.
  _2026-12-06_

## Left out

- **More than one Sketchpad.** Canvases cover structured boards.
- **Agent access.** See above.
