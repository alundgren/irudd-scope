# Prompts

> - **Job:** Product decisions for the Prompts tab: the editor, the picker and saving.
> - **Read when:** You change the Prompts tab.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Making ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Assemble one text-to-image prompt from library fragments and own words. Copy it.

## Decisions

- **A permanent built-in tab available at startup and in search.** First launch opens its
  empty editor. Closing hides it without deleting text or library items. Agent changes never
  select or reopen it. _2026-12-06_
- **One current prompt, seven fixed fields:** two rows of four columns with Subject spanning
  two in the first row. Fields are multiline wells in reading-size text; the full-width
  assembled prompt scrolls below a horizontal divider. _Why:_ all seven stay visible together.
  _2026-12-06_
- **The divider is a brass grip** that drags, takes arrow keys with Shift for larger steps, and
  Home to reset. Its position survives restart. _2026-12-06_
- **Each field heading is a button that opens a full-window picker** with field guidance,
  search across names, fragments and descriptions, and explicit pagination. Example images load
  near the visible area. Its search and return control stay above the list. Each item has a Use
  fragment button, which reads Use again on the one already picked. Escape closes the picker before leaving fullscreen. _2026-12-06_
- **Picking copies text into the field.** Editing the copy never changes the library, and
  library edits never change field text. The item title and an Edited tag identify the copy.
  Restore rereads the library fragment explicitly. _2026-12-06_
- **Clear, replacement, Restore and Reset offer Undo in a notice.** Further text changes,
  including an agent's, dismiss it so it cannot replace newer work. Reset clears only current
  choices and text. _2026-12-06_
- **Output uses the fixed field order,** highlights the matching text on field focus or hover,
  shows a word count and offers Copy prompt. _2026-12-06_
- **Typing saves automatically with revision checks;** new typing and the cursor stay in place
  while earlier writes finish. A conflict keeps local text visible and offers Keep my edits,
  Use saved prompt and Copy my text. _2026-12-06_
- **A failed save blocks hiding or quitting,** with Keep open available on quit. _2026-12-06_
- **Prompt actions holds library ZIP export** through a native save dialog. _2026-12-06_

## Left out

- **A library editor and generation controls.** CLI agents curate; other tools generate.
- **Saved prompt history.** There is one current prompt.
