# Structured plans

> - **Job:** Product decisions for plan tabs: the overview and the work items table.
> - **Read when:** You change how a plan is shown.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Steering ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Read the plan. See what is done and what is blocked. Copy the next instruction back
to the agent.

## Decisions

- **Agents create plans; Scope offers no manual creation.** Plans have an immutable unique
  name and start permanent. Later updates respect the person's permanence choice. _2026-12-06_
- **Overview and Work items are two buttons on a compact toolbar.** Overview gives
  the authored HTML the rest of the well. _2026-12-06_
- **The overview document is a borrowed surface.** Authored plans use a dark neutral
  presentation with strong scenario boundaries; trusted scripts and external resources run.
  _2026-12-06_
- **Work items is a table on the bench in plan order:** Done, Work item, Outcome, Depends on.
  Done shows a check mark; others show nothing. Items whose dependencies are not done are
  dimmed. _2026-12-06_
- **Selecting a title expands one row at a time** with context, constraints and full checks,
  each labelled Passed, Failed, Blocked, Stale or No evidence on an outlined label: green for Passed, red for
  Failed, an amber outline with bone words for Blocked and Stale, muted for No evidence.
  _2026-12-06_
- **Agents record progress; the table has no status controls.** _Why:_ the plan is evidence,
  not a to-do list the person maintains. _2026-12-06_
- **Copy work item and Copy next-item instruction copy a short instruction** naming the plan
  commands, not the item data. _2026-12-06_
- **Reading position, selected view and selected item survive** tab switches, hiding, updates
  where content permits, and restart. _2026-12-06_

## Left out

- **Questionnaires, approval buttons and a prose sidebar.** Discussion stays in the coding
  session.
- **Status editing.** See above.
