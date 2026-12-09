# Agent retrospectives

> - **Job:** Product decisions for retrospective reports and their history.
> - **Read when:** You change how a retro is shown, reviewed or configured.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Steering ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Read each finding. Accept, edit or reject its proposed correction. Ask the agent to
look further.

## Decisions

- **A retro starts when the person asks an existing coding agent.** Scope shows the
  agent-authored HTML report with a scoped interactive SDK. The report is a borrowed surface.
  _2026-12-06_
- **Accept, edit and reject record review decisions only.** They run no commands and write no
  destination files. Comments and investigation requests go to the agent through a listener or
  Copy agent request. _2026-12-06_
- **There is no Finish button.** Finishing is an instruction to the agent in the conversation.
  _Why:_ the agent applies the outcome, so the agent ends it. _2026-12-06_
- **Reports start directly with findings.** Each says what happened, its effect and the
  proposed correction; counts, methods and coverage limits sit in a collapsed Evidence
  section. _2026-12-06_
- **Retro tabs start permanent.** Completed reports stay in a history list and reopen
  read-only, without starting or resuming a session. _2026-12-06_
- **Destination previews show the exact content, source host and personal or project scope.**
  Unavailable destinations are omitted. OKF destinations appear only while Memory is on with a
  repository or a local folder.
  _2026-12-06_
- **Neither Scope's memory lever nor a retro changes a harness's own memory setting.**
  _2026-12-06_

## Left out

- **Introductory summaries, setup status, source inventories, standalone metrics tables and
  session lists.** The Steering persona came for findings.
- **Editing a finished report.** History is a record.
