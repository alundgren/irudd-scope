# Memory and Librarian

> - **Job:** Product decisions for the Librarian tab, dreaming review and what memory shows.
> - **Read when:** You change Librarian, dreaming, or memory status.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Memory and sync controls live in Settings ([settings.md](./settings.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Returning ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Find and read a memory. See what changed and who decided. Decide the few proposals
that need a person.

## Decisions

### Librarian

- **A permanent built-in tab with Browse, Connections, Stages, Activity and Machines** as
  page tabs. They share one selected memory and each keep place, filters and
  scroll across restart. _2026-12-06_
- **No view changes memory.** Editing and discussion belong to the coding session. _2026-12-06_
- **Memories read on paper; lists, filters and tables sit on the bench.** _2026-12-06_
- **Browse opens a small page of folders and memories.** Search and the Stage, Kind, Applies
  to and Tag filters replace it with results that stay beside the memory being read; in a tab
  under 900 px wide the memory replaces them, with Back to results. Counts
  cover the whole library; combined with search they cover the first 300 hits and say so.
  _2026-12-06_
- **The reader shows stage, kind, applicability and review as plain details,** tags as filter
  tags, references with broken targets explained, backlinks and a back trail. _2026-12-06_
- **Connections draws explicit links one or two steps out with a capped node count,** and lists
  every connected memory with its relation for keyboard use. Shared tags are an optional
  overlay labelled as not a reference. _2026-12-06_
- **Stages says a stage is not an approval.** _2026-12-06_
- **Activity lists changes newest first and says what it cannot attribute.** Each shows who
  proposed and decided, why, before and after text and sources. Recorded evidence opens
  read-only. _2026-12-06_
- **Machines is read-only status.** A machine with sync off shows only "Sync is off"; one that
  keeps memory without a repository shows "Local only (Git sync is off)" with its details. A disconnected remote keeps the session's last details marked possibly out of date.
  It lists what Scope cannot know and links to Settings. _2026-12-06_

### Dreaming

- **Dreaming starts when the person asks their agent.** Scope supplies no chat, model call,
  agent launch or automatic finish. _2026-12-06_
- **The agent does routine curation and presents only the changes that need the person.**
  _2026-12-06_
- **Each human decision fills the reading area** with its reason and the proposed text; the
  comparison with the current text and the evidence are collapsed. Search, lists and unrelated controls are absent. Accept proposal is
  the one yellow button; Reject proposal is a plain button. _2026-12-06_
- **A decision records the exact displayed revision.** A changed proposal or evidence fails
  visibly and keeps the decision. Then the next undecided proposal appears. _2026-12-06_
- **Finishing needs an explicit instruction in the conversation and no unresolved proposals.**
  Restart invalidates the agent connection; only a requested resume reattaches. _2026-12-06_
- **Weekly reminders never begin dreaming.** Missed reminders produce one notice. _2026-12-06_

### Selecting memory

- **Selecting a folder never migrates existing memory.** An older bundle reports Migration
  needed with an agent request. _2026-12-06_
- **Memory reading and Git sync are separate levers.** _2026-12-06_

## Left out

- **Editing in Librarian.** The agent session edits; Librarian shows.
- **Background curation.** Nothing happens to memory unless the person asked.
