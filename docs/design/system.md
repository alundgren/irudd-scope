# Scope design system: workshop bench

> - **Job:** The identity, the signal table, the emphasis ladder, the principles, the tokens and components to use, the contrast and cost rules, standing decisions, which tool checks each rule, and the shared words.
> - **Read when:** You build or style anything people see, write UI copy, or review a UI change.
> - **Does not hold:** What a screen shows ([areas/](./areas/)), who it is for ([journeys.md](./journeys.md)), review steps ([review.md](./review.md)) or token values ([tokens.css](../../apps/desktop/src/renderer/tokens.css)).

## Identity

The owner decided this. A change keeps it and never trades it for a generic look.

- **Look:** A workshop bench. A brushed aluminium strip across the top holds the tabs. A putty
  enamel cabinet holds the drawer, dialog heads and the rows of Settings. The work lies on a
  green cutting mat. Black cast iron carries whatever is selected and whatever holds an action.
  With the wordmark hidden, every Scope-owned screen, including startup, empty, loading and
  error states, still looks like Scope.
- **Type:** Big Shoulders Display, heavy and uppercase, for the one title of a surface. IBM
  Plex Sans, in sentence case, for everything else in the interface and for prose. JetBrains
  Mono only for code, paths, commands, IDs, shortcut hints, numeric table columns and label
  tape. All three are bundled; nothing loads from the network.
- **Colour:** Materials, each with one job. Aluminium, putty and iron are structure. Ink is
  text on the light materials and bone is text on the dark ones. Brass is the part a hand
  grips and drags. Yellow enamel, green, red, amber, steel blue and blue each carry the one
  meaning the [signal table](#signals) gives them. The kind enamels name what a drawer row
  holds. Text is coloured to carry state in four places only: red lettering on a destructive button,
  failure lettering, the kind's name under a drawer title, and an outcome word in a tool
  view's table or list. Charts and code use the oxide set.
- **Light and dark sides:** Iron and the mat are dark and take bone lettering. Putty,
  aluminium and paper are light and take ink. A control reads its surface's side, so one
  button or field suits either. `fm-light` and `fm-dark` name the side where markup puts
  controls on the other one.
- **Depth and surfaces:** Raised can be pressed, inset holds a value, flush is information or a tool that lies in its
  surface.
  A raised control shows its travel as a hard wall beneath it and loses the wall when pressed.
  Light comes from the top; shadows are short and hard. Nothing glows.
- **Texture:** Only aluminium is brushed, and a surface draws the texture once across its
  whole width. Raised caps carry a fine grain. Putty is paint and iron is cast: neither has texture. The canvas mat carries a
  grid; the bench under tool views carries none. Paper and cards carry none.
- **Corners, density, icons and motion:** Cut-sheet corners of 2 to 4 px; only knobs, bolts,
  raised icon buttons, the lever's slot, the lead screw, the presentation pointer and the unread dot are round. Comfortable desktop density: 36 px controls, 28 px tool
  controls, 44 px rows. The tab strip is the exception: it is as low as its lettering allows,
  because it is on screen all day and what it gives up goes to the artifact. Lucide icons at
  1.8 px stroke, 2.2 px in a kind tile. Motion is mechanical and mass picks the curve: light parts spring, heavy plates
  land with one short rebound. Gears turn only while Scope works.
- **Decoration is rationed.** Corner bolts, `.fm-bolt`, appear in one place only: a dialog, the
  one plate fixed over the work until it is answered. The bolt that keeps a tab is a control. Gears appear only as the working indicator.
  A hazard stripe appears only on the edge of a warning or a failure and on the Trashcan
  interlock. Label tape appears only as the name of the machine a remote artifact comes from.
  Nothing else is ornament: no rust, lamps, rivets, nameplates or engraving. _Why:_ a mark that
  appears everywhere stops meaning anything, and ornament on a surface used for hours every day
  costs space and attention.
- **Intensity:** Two tokens set how strong the texture is: `--fm-intensity-plate` for the
  brushed streaks on aluminium and `--fm-intensity-cap` for the grain on caps. 1 is the full
  tile and 0 is a plain plate. Change the strength there and nowhere else.
- **Appearances:** One look. Scope has no light or dark variants, no Appearance setting, and
  does not follow the system appearance.
- **Borrowed surfaces:** The native title bar, menus and file dialogs
  keep the platform look, drawn dark. Authored HTML and images keep their own styling, as do
  the pictures on canvas cards. A page that sets no colours of its own reads as a dark page.
  The Excalidraw editor keeps its own controls, headings and focus marks, coloured through its
  theme variables. These are exempt
  from the wordmark test.
- **Subject first:** The selected artifact is the largest thing on screen and nothing in the
  frame moves or shines to compete with it.
- **Not us:** No flat fills with 1 px grey borders. No glass, blur or soft ambient shadows. No
  neon, glow or glowing outlines. No pill buttons or fully rounded cards. No gradient accent or
  second accent colour. No small uppercase tracked labels above groups. No badge or dot for a
  state that is normal and permanent. No fade-in from nothing and no idle animation.

## Signals

Each meaning has one colour and one form, and each colour has one meaning. A component shows a
state only in the way this table gives, and uses a colour, form or position from it for nothing
else. An outcome is always its glyph, its colour and words together, so no colour is read
alone.

| Meaning            | Colour                     | Icon         | Form and place                                                                                                                                                       |
| :----------------- | :------------------------- | :----------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary action     | Yellow, `--fm-primary`     | None         | The whole cap of one raised pushbutton, `.fm-btn--primary`. One per window or topmost overlay. It sits on iron or bench green, never on a light surface              |
| Selected           | Black iron, bone lettering | None         | A black-iron plate under the selected tab, drawer row, open Settings section or held-down key on a light surface. On iron, a lighter key with a bone bar at its foot |
| Open page          | Bone                       | None         | The bone bar under the lettering of the open page in `.fm-tabs`, on bench green                                                                                      |
| Chosen option      | Bone plate, ink lettering  | None         | The held key in `.fm-choice`, on bench green                                                                                                                         |
| Typing goes here   | Bone; ink on light         | None         | A ring, `--fm-focus`, around a field a person types into: inputs, textareas, search fields and short editable text. A page that is all text shows no ring            |
| Keyboard's place   | None: light                | None         | Stronger light on the control's own surface. No ring                                                                                                                 |
| Success            | Green, `--fm-success`      | Tick         | The glyph before words on a `.fm-notice--success`                                                                                                                    |
| Failure            | Red, `--fm-failure`        | Octagon      | The glyph before words that say what to do, with a hazard edge, on a `.fm-notice--failure`                                                                           |
| Warning            | Amber, `--fm-warning`      | Triangle     | The glyph before words, with a hazard edge, on a `.fm-notice--warning`                                                                                               |
| Information        | None: bone                 | The letter i | The glyph before words on a `.fm-notice`                                                                                                                             |
| In progress        | Steel blue, `--fm-working` | None         | The moving fill of a `progress` lead screw when the length is known; meshed `.fm-gears` with a few words when it is not                                              |
| Unread             | Blue, `--fm-unread`        | None         | The one dot in Scope, `.unread-dot`: before the title of a tab or drawer row, on the drawer button for unread tabs off the strip, and on Search for unread artifacts |
| On and off         | None                       | None         | Where the lever of a `.fm-toggle` rests, with the word On or Off beside it; a tick in a check well                                                                   |
| Destructive action | Red                        | The action's | Red lettering on a blackened cap, `.fm-btn--danger`; a red enamel cap, `.fm-btn--stop`, only in a confirmation or behind an interlock                                |
| Disabled           | None                       | None         | Down, matte, with a scribed or dashed outline and no brass; the words keep their contrast. Only where the person can enable it from the same view                    |
| Permanent          | None                       | Bolt         | A filled bolt head after the title in a tab and a drawer row; an outline bolt under the pointer offers it                                                            |
| Built-in           | None                       | Lock         | Where the bolt would be                                                                                                                                              |
| Kind of artifact   | The kind's enamel          | The kind's   | An enamel tile leading a drawer row, and the kind's name under the title in a cut of the same colour                                                                 |
| Remote machine     | None: black tape           | None         | Label tape, `.fm-dymo`: after a tab's title, on a drawer row's second line, in a Folder tab's toolbar and beside a remote in Settings                                |
| Grip               | Brass                      | None         | A brass part that is dragged or thrown: lever knob, slider knob, scroll thumb, divider, resize grip                                                                  |
| Search match       | Brass                      | None         | In a notebook's tree view only: a found page's border, the connector trail to it, a collapsed branch's hit badge and the line under matching words                   |

Yellow is the primary action and nothing else, apart from the presentation pointer, which lies
over borrowed content of any colour. Blue is unread and nothing else. Red covers loss, told
apart by form: a failure that happened, or an action that deletes. Brass is a grip everywhere
but a notebook's tree view, where it also marks what a search found. A kind enamel appears
only on a kind tile and the kind's name, never as a state.

Only a field a person types into shows a focus ring. The ring tells the field apart from the
controls around it. A page that is all text to write on, such as an open notebook page, is not
a field: the caret marks the place and there is no ring. Buttons, tabs, toggles, checks and keys
show keyboard focus as light on their own surface.

## Emphasis ladder

Emphasis follows rank. A rung follows the size of the decision, not how often it is used.

| Rung                                | Holds                                              | Treatment                                                                                  |
| :---------------------------------- | :------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| 1. Primary action                   | The one next step in the window or topmost overlay | Yellow enamel pushbutton, `.fm-btn--primary`. At most one; a reading view has none         |
| 2. Current location                 | Where the person is                                | The black-iron plate: the selected tab, drawer row or open Settings section                |
| 3. Secondary actions and navigation | Other moves                                        | Raised pushbutton, `.fm-btn`, and unselected tabs                                          |
| 4. Tool controls                    | Frequent small adjustments                         | `.fm-btn--tool`, `.fm-btn--small`, `.fm-btn--icon`, `.fm-seg`, `.fm-choice`, levers        |
| 5. Tertiary actions                 | Rare or reversible actions                         | `.fm-btn--link` for a text action; `.fm-btn--quiet` for Cancel; `.fm-btn--flush` for tools |
| 6. Static text                      | Labels, facts and statuses                         | No container: lettering in the surface's own colour, `.fm-detail` for the smaller size     |

Destructive actions enter at rung 3 or lower as `.fm-btn--danger`. Red enamel, `.fm-btn--stop`,
appears only inside a confirmation or behind an interlock.

## Principles

Each principle exists to help turn something down. When work breaks one, fix the work, not
the principle.

1. **Every material and signal has one job.** Aluminium is the strip, putty the cabinet, green
   the work, black iron the selection, brass the grip, yellow the primary action, blue unread.
   _Why:_ a look this rich only stays readable if each mark means one thing. Say no to brass
   decoration, yellow for selection or focus, an outcome colour reused for a new state, or a
   new material for one screen.
2. **The frame is light and still; the work is dark and central.** _Why:_ the artifact is the
   reason the window is open, and the drawer has to be readable at a glance. Say no to texture
   on the bench or paper, to anything on the mat but its grid, and to chrome that restyles authored content.
3. **Motion has a cause and a mass.** Something moves because a hand or a finished job moved
   it, on the curve its weight implies. _Why:_ that is what makes a control feel pressed rather
   than repainted. Say no to fades, decorative loops and identical easing on everything.
4. **Standard mechanism, our skin.** Selects, menus, checkboxes, dialogs and shortcuts work as
   the platform's do. _Why:_ nobody should relearn a control. Say no to rotary dials for
   numbers, hold-to-confirm, or any control that needs a hint to operate.
5. **Still when idle.** Gears and lead screws move only while Scope works or state changes.
   _Why:_ motion is the signal that something is happening. Say no to ambient animation.
6. **Words carry the meaning.** A glyph or a coloured edge repeats what the adjacent words
   already say. _Why:_ colour and form alone are guesses. Say no to icon-only state and to
   state shown by colour alone.
7. **A flourish must report or orient.** Each texture, edge, glyph and movement tells the
   person what a thing is, what state it is in or where to act, or it is one of the rationed
   decorations in the identity. _Why:_ ornament added because a surface looked plain is noise.
   Say no to anything whose only reason is that the screen looked empty without it.
8. **Nothing moves under the pointer.** Hover and focus change light and colour, never size or
   position. A part that appears on hover, such as a tab's Close, has its place reserved
   before the pointer arrives. A state such as selected or unread takes no room that its
   absence gives back: tabs keep one height and one width in every state. _Why:_ a target that
   shifts as the pointer reaches it is missed, and a strip whose tabs change size looks
   broken. Say no to hover lifts, to parts that appear by pushing their neighbours, and to a
   selected state that is taller or wider.

## Tokens and components

Values live in [tokens.css](../../apps/desktop/src/renderer/tokens.css).
[style.css](../../apps/desktop/src/renderer/style.css) maps them to the roles a control reads
from its surface. Use these roles; don't copy values.

| Role                                | Token                                                                                                                    |
| :---------------------------------- | :----------------------------------------------------------------------------------------------------------------------- |
| The strip and floating tool plates  | `--fm-alu`, `--fm-alu-hi`, `--fm-alu-lo`, `--fm-alu-line`, `--fm-mat-alu`                                                |
| The cabinet                         | `--fm-putty`, `--fm-putty-hi`, `--fm-putty-lo`, `--fm-putty-line`, `--fm-mat-putty`; `--fm-parchment` for its wells      |
| Iron: structure on the dark side    | `--fm-steel-950` to `--fm-steel-200`, `--fm-mat-iron`                                                                    |
| The plate under a selection         | `--fm-mat-selected`, `--fm-selected-edge`; `--fm-bar` where a selection has no plate                                     |
| Text on iron, the bench and the mat | `--fm-bone`; `--fm-bone-dim` on iron and the bench; `--fm-bone-quiet` and `--fm-bone-sub` on iron only                   |
| Text on putty, aluminium and paper  | `--fm-ink`, `--fm-ink-dim`, `--fm-ink-link`                                                                              |
| The work                            | `--fm-board` with `--fm-tex-grid` for a canvas; `--fm-bench`, `--fm-bench-raised`, `--fm-bench-line` for tool views      |
| Reading surface                     | `--fm-paper`, `--fm-paper-shade`, `--fm-paper-line`                                                                      |
| Primary action                      | `--fm-primary`, `--fm-primary-hi`, `--fm-primary-lo`, `--fm-primary-wall`, `--fm-on-primary`                             |
| Outcomes, work in progress, unread  | `--fm-success`, `--fm-failure`, `--fm-failure-ink`, `--fm-warning`, `--fm-working`, `--fm-unread`                        |
| Kinds of artifact                   | `--fm-kind-*`: the tile, its ink on putty and its light cut on iron                                                      |
| Grips                               | `--fm-brass`, `--fm-brass-hi`, `--fm-brass-lo`, `--fm-brass-wall`, `--fm-mat-brass`                                      |
| Destructive                         | `--fm-danger-text`, `--fm-red-enamel`, `--fm-red-enamel-hi`, `--fm-red-enamel-lo`, `--fm-red-wall`                       |
| Chart and code categories           | `--fm-oxide-1` to `--fm-oxide-5`, `--fm-code-*`                                                                          |
| Strength of texture                 | `--fm-intensity-plate`, `--fm-intensity-cap`                                                                             |
| Texture tiles                       | `--fm-tex-brush`, `--fm-tex-grain`: PNG files in `apps/desktop/src/renderer/textures/`                                   |
| Type                                | `--fm-font-display`, `--fm-font-ui`, `--fm-font-mono`, `--fm-text-*`, `--fm-leading-*`, `--fm-weight-*`                  |
| Space, corners and size             | `--fm-space-*`, `--fm-radius-*`, `--fm-control`, `--fm-control-compact`, `--fm-row`, `--fm-tab-height`, `--fm-tab-width` |
| Depth                               | `--fm-raise-1`, `--fm-raise-3`, `--fm-inset-1`, `--fm-inset-2`, `--fm-inset-putty`, `--fm-edge-hi`, `--fm-edge-lo`       |
| Motion: durations                   | `--fm-dur-press`, `--fm-dur-release`, `--fm-dur-throw`, `--fm-dur-slide`, `--fm-dur-drop`, `--fm-dur-mark`               |
| Motion: curves by mass              | `--fm-ease-press`, `--fm-ease-out`, `--fm-spring-light`, `--fm-spring-throw`, `--fm-thud`                                |

Shared controls are in [components/ui](../../apps/desktop/src/renderer/components/ui).

| Need                                  | Use                                                                          | Not                                       |
| :------------------------------------ | :--------------------------------------------------------------------------- | :---------------------------------------- |
| The one main action                   | `.fm-btn--primary` on `button.tsx`                                           | A second primary, or yellow on light      |
| A supporting command                  | `.fm-btn`; `.fm-btn--tool` inside a tab's toolbar                            | Link styling for an action                |
| Cancel or dismiss                     | `.fm-btn--quiet`                                                             | A raised button competing with the action |
| A tool that lies in its surface       | `.fm-btn--flush`, `.fm-btn--icon`                                            | A raised cap for every icon               |
| An exclusive choice of two to four    | `.fm-seg` interlocked keys on `segmented-control.tsx`                        | Tabs inside a tab, or a select            |
| Switching what a tool view shows      | `.fm-tabs` on `tabs.tsx`                                                     | `.fm-choice`                              |
| Picking one option for a list         | `.fm-choice` on `segmented-control.tsx`                                      | `.fm-tabs`                                |
| A choice from a longer list           | `.fm-select` and `.fm-select-popup` on `select.tsx`                          | A custom wheel or dial                    |
| A setting that applies at once        | `.fm-toggle` lever with the word On or Off, on `switch.tsx`                  | A checkbox                                |
| An option that applies with something | `.fm-checkbox` on `checkbox.tsx`                                             | A lever                                   |
| A typed value                         | `.fm-input`, `.fm-textarea` on `input.tsx`, `textarea.tsx`, with `field.tsx` | A raised field                            |
| A range value                         | `.fm-slider` with brass grip on `slider.tsx`                                 | A custom dial                             |
| A decision that blocks                | `.fm-dialog` with corner `.fm-bolt`s, on `dialog.tsx` or `alert-dialog.tsx`  | A notice                                  |
| A floating panel beside its trigger   | `.fm-popover` on `popover.tsx`                                               | A modal dialog                            |
| A list of actions from a button       | `.fm-menu` and `.fm-menu-item` on `menu.tsx`                                 | A select                                  |
| Searchable actions or items           | `.fm-command` on `command.tsx`                                               | A hand-rolled list                        |
| A collapsible section                 | `collapsible.tsx`                                                            | An unlabelled disclosure                  |
| Split panes with a brass divider      | `.fm-resizable-handle` on `resizable.tsx`                                    | A custom drag listener                    |
| A problem someone must act on         | `.fm-notice` with its outcome's glyph, words and one action                  | A dialog                                  |
| Something that happened, with Undo    | `.fm-notice` with the words and Undo                                         | A dialog                                  |
| An artifact nobody has looked at      | `.unread-dot`                                                                | Any other dot, badge or count             |
| The machine a remote artifact is from | `.fm-dymo`                                                                   | Tape as a general tag                     |
| Work with known progress              | `.fm-progress` on `progress.tsx` or a native `progress` element              | A spinner                                 |
| Work of unknown length                | `.fm-gears` with a few words, on `working.tsx`                               | A bare spinner, or gears as decoration    |
| A movable toolbar or content window   | `floating-overlay.tsx`                                                       | A hand-placed absolute box                |
| Prose Scope renders                   | `.fm-paper` at `--fm-reading-width`                                          | Prose on iron or putty                    |
| A fixed command example               | `.fm-cmd`                                                                    | An input well                             |
| Code, a path, an ID, a shortcut       | `.fm-mono`                                                                   | Mono on anything else                     |
| The one title of a surface            | `.fm-title`                                                                  | Uppercase anywhere else                   |

## Contrast

Every text style in every state, disabled text and placeholders included, reaches 4.5:1
against the surface actually behind it. Text of 24 px or more, or bold from 18.66 px, reaches
3:1, as do icons.

What keeps it passing:

- Bone goes on iron, the bench and the mat. Bone-dim goes on iron and the bench.
  Bone-quiet and bone-sub go on iron only.
- Ink and ink-dim go on putty, aluminium and paper.
- A cap that carries dark or coloured lettering has its own face: the yellow cap stays light
  from top to bottom, the red cap stays dark enough for white, and red lettering sits on a
  blackened cap.
- Disabled is shown by depth, matte finish and an outline. Its text never fades.
- Failure lettering or a failure glyph on putty uses `--fm-failure-ink`.

## Cost

A look built from materials can cost frames. These keep it cheap:

- Textures are PNG tiles drawn ahead of time. Nothing computes a texture at run time: no SVG
  filter, `filter`, `backdrop-filter` or `mask`.
- Motion that loops, follows the pointer, or covers more than a control changes `transform`
  and `opacity` only. A one-shot state change on a single control may also change its
  `box-shadow`.
- A shadow over scrolling content is at most 18 px of blur and never animates.
- Motion that loops runs only while work is in progress.

## Standing decisions

Settled. Reviewers don't raise these as gaps.

- **Platforms:** macOS and Windows 11 x64. Windows keeps its native title bar and window
  buttons; macOS uses the strip as the draggable title area with native buttons hidden.
  Shortcuts use Ctrl on Windows and Command on macOS. Menus and file dialogs are native.
  Scrollbars are Scope's.
- **Windows and sizes:** One main window, used full screen on a laptop or a large monitor.
  Designed at 1920×1080 and correct at 1440×900. New work is not designed below 1280 px wide:
  no stacked, narrow or mobile layouts. A few tool views have narrow breakpoints. Open tabs, order, selection and positions are restored
  on relaunch.
- **Appearances:** One look, because the identity is a set of materials, not a palette. No
  theme switch, no `prefers-color-scheme`, no native appearance support.
- **Casing:** Sentence case in source text everywhere. Only the one title of a surface is set
  uppercase.
- **Motion preference:** With reduced motion requested, travel durations are zero and every
  state still changes.
- **Left out on purpose:** Screen-reader polish beyond what `@ui-sdk` provides automatically (ARIA
  roles, states and keyboard interactions come from `@ui-sdk` controls). Sound. A second theme. A
  tab count limit. Rust, wear and lamps.

## Enforced rules

Tools check these. Reviewers read the output instead of checking by hand.

| Rule                                                                                                                                                                     | Checked by            |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------- |
| Formatting, lint and plugin import boundaries                                                                                                                            | `vp run check`        |
| Docs name real tokens, classes, components and links, and declared token contrast pairs meet the floors                                                                  | `vp run design:check` |
| Rendered layout: no horizontal scroll, clipping, covered/unreachable controls, overlap, double primary, drag-region controls or console errors at 1920×1080 and 1440×900 | `vp run ui:inspect`   |

## Judgment rules

No tool checks these well. Review judges them, so build to them.

- **Nothing is a dead end.** Empty, failed, blocked and offline states say why and offer the
  one action that moves forward. A failed load never looks empty.
- **No plumbing on screen.** No internal names, enum keys, raw data or stack traces, including
  in text Scope generates. Artifact IDs and paths appear only where the person asked for them.
  Copy talks about the person's task, never about how Scope is built.
- **The focus ring marks typing.** A field a person types into shows the ring when it
  has focus, so it stands apart from the controls around it. Nothing else does. A page that
  is all text shows the caret alone.
- **What the screen says is true now.** Counts, statuses and offered actions come from current
  state, and two places showing the same thing agree. Unavailable actions are omitted, not
  disabled, unless the person can make them available from the same view.
- **Depth tells the truth.** Nothing raised is inert, a flush control responds under the pointer,
  and a fixed value is never drawn in a well.
- **One meaning per signal.** A state is shown the way the [signal table](#signals) gives and
  nowhere differently; no colour, form or position from the table is used for anything else.
- **A mark reports a state that can change.** An outcome glyph sits beside words, and the unread dot sits
  beside a title or on a button whose tooltip names it. Nothing else marks something that is always true; the lock on a built-in tab stands where
  the bolt would be.
- **Decoration stays rationed.** Corner bolts on dialogs, gears while working, a hazard edge
  on a warning, a failure and the Trashcan interlock, tape for a remote's name, and nothing else.
- **Any surface or pairing not in `tools/design-check.ts` meets the contrast floors** in
  [Contrast](#contrast) on the surface it lies on.
- **Colours, shadows and fonts come from tokens.** A component names a role and never a value.
- **Parts keep clear of edges.** A knob, cap, tick or fill sits inside its container with a
  gap on every side, the same at both ends of its travel, and lettering never touches the edge
  of its plate.
- **The look stays cheap.** A change follows [Cost](#cost).

## Words

- Buttons are a verb or verb and object. A trigger, its dialog title and its confirm button
  share one verb.
- Errors say what happened and what to do next.
- Workshop vocabulary stays in the look. Labels use plain words: Settings, not Control room.
- A hint never repeats its button, and a disabled button keeps its own label.

| Concept                             | Use                  | Avoid                          |
| :---------------------------------- | :------------------- | :----------------------------- |
| A thing an agent published          | artifact             | document, file, item           |
| Where an artifact is open           | tab                  | page, window                   |
| The left list of tabs               | drawer               | sidebar, panel                 |
| Recoverable deleted tabs            | Trashcan             | Trash, Bin, Recycle bin        |
| Retention states                    | Permanent, Temporary | Pinned, Saved, Kept, Ephemeral |
| Making a tab permanent              | Keep permanently     | Pin, Bookmark, Bolt            |
| Undoing a trash                     | Restore              | Recover, Undelete              |
| Another machine publishing to Scope | remote               | server, host, node             |
| The machine running Scope           | This PC, This Mac    | localhost, local               |
| The coding tool an agent runs in    | harness              | client, provider               |
| The window state hiding navigation  | Fullscreen           | Focus mode, Zen                |
