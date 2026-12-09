# Harnesses

> - **Job:** Product decisions for the Harnesses tab: the overview table and the reader.
> - **Read when:** You change the Harnesses tab.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Tending ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** See which skills and instruction files each machine's harnesses have. Spot
differences from This PC or This Mac. Read one file.

## Decisions

- **A permanent built-in tab opened from search, not created at startup.** _Why:_ most people
  check harnesses now and then, and a startup tab takes strip space from artifacts. _2026-12-06_
- **The tab shows only skills and instruction files, as names and counts.** Fingerprints,
  sizes, versions, sign-in, MCP servers and agents stay in the CLI and Copy as JSON. _2026-12-06_
- **The overview is one table on the bench.** Rows are Claude Code, Codex, Cursor, Grok Build
  and Shared skills. The table has one machine column, This PC or This Mac, headed with its scan time as
  relative time, refreshed every 30 seconds. _2026-12-09_
- **A difference from This PC or This Mac shows a warning glyph beside bone words:** "2 missing", "1 extra", Different and
  Missing; Same stays muted. No other machine is listed, so none of these appears. Not installed, Not found and Linked folder are
  plain text. _Why:_ the words and glyph carry the meaning without failing contrast. _2026-12-09_
- **Counts and file names are tool buttons that open the reader.** The reader has Back, the
  harness and machine as a title, and Copy NAME as JSON; below, a narrow list and the chosen
  file. The chosen item has the selected row treatment. _2026-12-06_
- **Instruction and skill files render as Markdown on paper,** without raw HTML and with links
  and images as plain text. A `SKILL.md` shows its frontmatter name as the title and
  description as one muted line. _2026-12-06_
- **Scope never follows links.** A linked item shows "Linked. Scope does not follow it."
  Files with more than one hard link, over 256 KiB or not UTF-8 show the reason instead of
  text. _2026-12-06_
- **Copy file text reads the file again** and says when it changed since it was shown.
  _2026-12-06_
- **Back or Escape returns to the overview and focuses the button that opened the reader.**
  _2026-12-06_
- **The toolbar has Copy agent request and Rescan.** Rescan shows "Scanning…". A failed scan keeps the last scan and shows a notice with Retry. There is no
  periodic scan. _2026-12-06_

## Left out

- **Any action that opens, edits or reveals a harness folder.** The tab is read-only by design.
- **Folder sizes and versions.** They are for agents, through the CLI.
