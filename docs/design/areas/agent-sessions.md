# Agent sessions

> - **Job:** Product decisions for the Agent sessions tab: threads, thread pages and tool calls.
> - **Read when:** You change the Agent sessions tab.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Returning ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** See where This PC or This Mac's T3 Code threads spent time, tokens and money. Find slow
and failing tool calls.

## Decisions

- **A permanent built-in tab opened from search, not created at startup.** It shows facts
  only; the person asks an agent to explain a pattern. _2026-12-06_
- **It uses the bench like every tool view.** Cards are flat plates, large numbers use the
  display face, and bars use the oxide set. _Why:_ one look across every tool view. _2026-12-06_
- **The toolbar has Threads and Tool calls as page tabs,** then a button naming what is shown,
  such as "This PC · All projects · last 3 days", and Reload. The button opens a panel with
  the machine, a Project select and a Time span select. Time span is 1, 3 or 7 days, 3 by
  default. Every view follows it. _2026-12-06_
- **Reading shows "Reading T3 Code history on This PC…" (or This Mac) with `.fm-gears`;** a later read keeps the
  current data and shows "Reading…" with `.fm-gears` in the toolbar. A failed read shows its
  reason with Retry. _2026-12-09_
- **Threads lists top-level threads newest first.** Each row shows title, project and child
  count, model tags, start as weekday and 24-hour time, Took, Agent time, a token bar,
  list-price cost, tool calls and failed calls. Every number covers the thread and all below
  it. _2026-12-06_
- **The token bar splits uncached input, cache read, the two cache writes and output,** in a
  fixed oxide order with a legend under the table. _2026-12-06_
- **The narrow left column is the only fold control;** the rest of the row opens the thread.
  _2026-12-06_
- **Search covers Titles, What they were told or What they reported.** _2026-12-06_
- **A thread page replaces the list,** with breadcrumbs through every parent, large numbers for
  the whole tree, and one section at a time: Tool calls (default), Threads, Messages.
  _2026-12-06_
- **Tool calls groups by Nothing, Program or Failure cause.** Nothing lists slowest first, up
  to 300, with search and a Failed only checkbox; a row opens its input and the first and last
  2 KB of output. The unmatched or unrecognised row is tinted amber and stays in the list.
  _2026-12-06_

## Left out

- **Advice or diagnosis.** Scope shows facts; an agent explains.
- **Live updating.** Reload is explicit, so numbers do not move while being read.
- **Other machines.** The tab reads This PC or This Mac's history only.
