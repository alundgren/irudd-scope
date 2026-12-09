# UI review

> - **Job:** The judgment a tool can't make: what to remove, whether the screen fits its primary persona and identity, and whether the change broke a decision.
> - **Read when:** Once per change that touches UI, by a reviewer with no implementation history: a subagent, a new session or a person.
> - **Does not hold:** Mechanical rules. Tools check those ([system.md](./system.md#enforced-rules)).

Inputs: the diff; [system.md](./system.md) for the identity, ladder, standing decisions,
judgment rules and words; the primary persona of each touched area in
[journeys.md](./journeys.md); and the touched [area files](./areas/).

Judge what the change touches and introduces. A screen it didn't touch that still differs from
the identity is not this change's finding; list it under Pre-existing.

## 1. Read the tool output

Don't recheck by hand what a tool checks. Confirm these ran, or list them under Not checked:

- `vp run check` (includes `vp run design:check`)
- `vp run ui:inspect` against the built desktop app
- the tests for the changed code, through `vp run test` with a filter

A failure is a blocker unless the tool is wrong, in which case report the tool bug too.

## 2. Walk the journey

1. Start the desktop from the checkout with its own data directory and synthetic artifacts
   ([development](../development.md)), never the person's running Scope or data.
2. Pick the anchor journey that covers the touched area, or write the 3–5 steps its primary
   persona would take.
3. Walk it with keyboard and mouse at 1920×1080 and 1440×900.
4. Check the states the change can produce: loading, empty, failed, content, and a long or
   unusual value such as a long title or more tabs than fit.
5. Open each dialog, menu and context menu the change adds or changes. Focus moves in, Escape
   closes the top layer, and focus returns to the trigger.
6. Operate each control the change touches and watch it move: press and release, throw,
   drop. Move the pointer on and off it and watch that nothing else shifts. Then repeat with
   reduced motion requested.
7. Take screenshots of what you check. A step you couldn't run goes under Not checked, never
   counted as a pass.

## 3. Judge

**Identity and hierarchy**

- With the wordmark hidden, does each touched screen still look like the
  [identity](./system.md#identity)? Name any part that has fallen back to a framework
  default: a flat fill, a grey 1 px border, a soft shadow, a fade.
- Blurred by 8–12 px, does it read in ladder order? In greyscale, do the primary action,
  current location and selection stay distinct?
- Is there more than one yellow enamel button, or a rare action drawn louder than everyday ones?
- Does each material keep its one job? Look for brass that cannot be gripped, corner bolts anywhere
  but a dialog, gears that are not reporting work, a hazard stripe or label tape used as
  decoration, and rust, lamps or glow anywhere.
- Is there texture anywhere but brushed aluminium, cap grain and the mat's grid, or a texture that restarts partway across a
  surface?
- Does lettering match its surface: ink on putty, aluminium and paper, bone on iron and the
  mat? Is the yellow cap on a light surface?
- Does new or changed text meet the [contrast floors](./system.md#contrast) on the surface it
  lies on, in every state including disabled?
- Does every part sit clear of its container's edge, the same at both ends of its travel?
- Is a shortcut hint flat text, with nothing raised inside a button?
- Is there a small uppercase or tracked label above a group, or a mono tag on something that
  is not code, a path, an ID or a key?
- Does anything raised do nothing, or a flush control give no response under the pointer?

**Signals**

Check each new or changed component against the [signal table](./system.md#signals), row by
row:

- Which states can it show? Is each one shown in the table's form, colour and position, the
  same as everywhere else?
- Does it use a colour, form or position from the table for something the table doesn't give
  it: yellow that is not the primary action; blue that is not unread; an outcome colour for a
  new state; a black-iron plate or bone bar on something that is not selected or open; a kind
  enamel as a state; a focus ring on anything but a field a person types into; a bar, ring,
  dot or coloured edge as decoration?
- Does a notice say which outcome it is with the outcome's glyph, colour and words together,
  and do a progress bar and the gears carry words naming the work?
- Does it need a meaning the table lacks? Then the table changes first, with the owner's
  approval.
- Does a dot, badge or chip mark something that is always true? Does any outcome glyph lack a
  word, or an unread dot sit anywhere but beside a title or on the drawer button or Search?

Any yes to the second or fifth question, or a no to the third, is a blocker.

**Motion and cost**

- Does each moving part have a cause, the curve its mass implies, and an effect that follows
  the control? Does anything move while Scope is idle?
- Does anything change size or position when the pointer arrives, when it gets focus or when
  it is selected? Does a part appear on hover without a reserved place? Blocker.
- Does the change follow the [cost rules](./system.md#cost): no texture computed at run
  time, and nothing but `transform` and `opacity` changing in motion that loops, follows the
  pointer or covers more than a control?

**Subtraction**

- What could be removed because the primary persona doesn't need it? Look hardest at what the
  change added, and at decoration near the artifact. For each texture, edge, glyph and
  movement the change adds: what does it report, or where does it point? "It looked plain
  without it" is a finding.
- Is the main job at the top, with settings and status after it or elsewhere?

**Decisions**

- Did the change add or edit a decision, or change a token the identity names, without the
  owner's approval in the change? Blocker.
- Does the code contradict a decision the change left alone, a
  [judgment rule](./system.md#judgment-rules) or a
  [standing decision](./system.md#standing-decisions)? Blocker.
- Does a colour, shadow or font appear as a value where a token exists, or is a control built
  by hand where [components](./system.md#tokens-and-components) has one, or one of `.fm-tabs`,
  `.fm-choice` and `.fm-seg` used for another's job?
- Can a state the change produces leave the person with no way forward, show a failed load as
  empty, show an internal name, or offer an action or number that is not true now?

**Words**

- Do labels follow the [words](./system.md#words)?

## Report

- **Blocker:** a check failure, a broken decision or judgment rule, an unapproved decision
  edit, a signal used for a second meaning or a state shown a second way, an off-identity or
  generic surface the change introduced, texture or motion that competes with the artifact, a
  dead end, a failed load shown as empty, or internal names on screen.
- **Suggestion:** a concrete improvement to hierarchy, identity, motion or subtraction worth
  doing in the same pass.
- **Pre-existing:** problems on touched screens that the change didn't cause.

Each finding gives where (screen, state, size, `file:line` when known), evidence (screenshot or
check output), why it hurts the primary persona, and the smallest fix. One defect on several
screens is one finding.

End with **Worth keeping** (what works and must not regress) and **Not checked** (what you
couldn't run, and why). The verdict is **Changes needed** when there is a blocker,
**Incomplete** when a required check, window or journey couldn't run, and **LGTM** otherwise.

The reviewer reports and stops. The author fixes the findings in one pass, reruns the affected
checks, and stops.
