# Pull request inboxes

> - **Job:** Product decisions for PR inbox tabs and their content windows.
> - **Read when:** You change the PR inbox host, its refresh, or its windows.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Steering ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** See whose turn each open PR is. Inspect one PR without losing place. Keep private
notes and snoozes.

## Decisions

- **Each inbox is a permanent named HTML app for one GitHub repository,** created by an agent.
  It is a built-in tab with the lock. Agents can replace its HTML and script while Scope keeps
  PR data, notes, snoozes and review decisions. _2026-12-06_
- **The app is a borrowed surface; the status line and content window frames are Scope's.**
  Windows are iron plates with compact tool controls. _2026-12-06_
- **Open PRs refresh automatically, drafts included.** Visible inboxes aim for 30 seconds,
  inspected PRs 15 seconds, background repositories five minutes, lengthened when cost or
  quota requires. A quiet status line in words reports last refresh, target and retry time.
  _2026-12-06_
- **Sync is an explicit fallback icon action.** A failed read keeps the cached list and
  retries; its tooltip explains, and authentication failures name `gh auth login`. Rate-limit
  waits apply to Sync too. _2026-12-06_
- **Unknown stays Unknown.** First load shows the full list before computed facts finish;
  checks, mergeability and conversation state say Unknown until read. A PR is removed only by a
  complete membership read, or when a refresh of the inspected PR finds it closed or merged. _2026-12-06_
- **Opening a PR captures its review queue and displayed commit.** Background refreshes never
  move the person or change the displayed code. A newer head offers Load latest commit; a
  changed base offers Load latest comparison. _2026-12-06_
- **Mark this commit reviewed is explicit** and records the displayed commit; opening only
  records inspection. _2026-12-06_
- **Local actions never write to GitHub.** Notes keep unsaved text through refresh and failed
  writes; a conflicting edit offers Use saved note or Keep my note. Snoozes have presets, a
  custom date, optional wake on new commits, and Undo. Open on GitHub handles comments, reviews
  and merges. _2026-12-06_
- **Content windows move, resize and maximise over the mounted inbox.** Drag the title or
  frame; the frame and resize control take arrow keys; Escape closes the focused window after
  its HTML has had the key. Position, size and drafts are temporary and survive tab switches.
  _2026-12-06_
- **Preloading is explicit:** up to twenty selected rows. It never marks a PR inspected.
  _2026-12-06_
- **Pending edits flush before closing or replacing the HTML;** a failed flush keeps the app or
  window open. _2026-12-06_
- **Deleting the inbox artifact through the CLI deletes its review data;** closing or trashing
  only hides the tab. _2026-12-06_

## Left out

- **Closed PR history.** The inbox is about what needs attention now.
- **Search and sort in the starter app.** Projects add what they need.
- **Writing to GitHub.** The browser, with the person's login, does that.
