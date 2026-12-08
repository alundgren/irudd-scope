# Personas and journeys

> - **Job:** Decide who each area is for, what they need first, and what is deliberately left out, before anyone builds.
> - **Read when:** Scoping a feature, deciding what goes on a screen or in shared chrome, or cutting scope.
> - **Does not hold:** Component and copy rules ([system.md](./system.md)), per-area decisions ([areas/](./areas/)), or a list of bugs.

Each area is designed for one primary persona. Other people can still do their work there,
but they don't add things to its default view. These are the owner's decisions
([index.md](./index.md#the-decision-rule)).

## Personas

Scope has one user: a developer who runs several coding agents. The personas are that person
in different situations.

| Persona        | Knows                                                  | Doesn't know                                           | Wants                                                           |
| :------------- | :----------------------------------------------------- | :----------------------------------------------------- | :-------------------------------------------------------------- |
| **Inspecting** | What they asked an agent for a few minutes ago         | What the agent actually produced, or which tab it is   | To read or try the artifact at full size and judge it           |
| **Returning**  | Roughly what was published yesterday                   | Which tabs are new, changed, expired or worth keeping  | To find one thing, clear the rest, and lose nothing by accident |
| **Steering**   | The task in the agent session next to Scope            | The current state the agent recorded: plan, PRs, files | To see that state, decide, and carry an instruction back        |
| **Tending**    | That something needs setup: a remote, a key, an update | Where the setting is or what state the machinery is in | To fix it and leave, without reading documentation              |
| **Making**     | Their own idea                                         | Nothing about Scope matters here                       | A surface that stays out of the way and keeps their work        |

Everyone includes keyboard users.

## Areas and what they leave out

| Area                                            | Primary persona | Top jobs                                                          | Not designed for                          | What we leave out                                                                  |
| :---------------------------------------------- | :-------------- | :---------------------------------------------------------------- | :---------------------------------------- | :--------------------------------------------------------------------------------- |
| **[Workspace](./areas/workspace.md)**           | Inspecting      | See the selected artifact; notice new arrivals; switch tabs       | Managing many tabs at once                | Toolbars above the artifact, tab counts limits, creation buttons, status bars      |
| **Drawer and Trashcan** (in Workspace)          | Returning       | Find a tab; keep or trash it; recover one                         | Reading content                           | Headings, per-row trash buttons, a Trashcan count, previews                        |
| **[Settings](./areas/settings.md)**             | Tending         | Find one setting by search; see machinery state; fix a failure    | Browsing every option                     | An appearance section, expanded-by-default sections, a Save button                 |
| **[Folder](./areas/folder.md)**                 | Steering        | Look at the file the agent points to; find a file; small edits    | Being a code editor or file manager       | Open folder controls, rename and delete, multi-file editing, cached offline files  |
| **[Plans](./areas/plans.md)**                   | Steering        | Read the plan; see what is done; copy the next instruction        | Editing plans or tracking status by hand  | Status controls, approval buttons, comment threads                                 |
| **[Pull requests](./areas/pull-requests.md)**   | Steering        | See whose turn each PR is; inspect one; note and snooze           | Writing to GitHub                         | Comment, review and merge actions; closed PR history                               |
| **[Retrospectives](./areas/retrospectives.md)** | Steering        | Read findings; accept, edit or reject each                        | Running or finishing the retro            | Summaries, metrics tables, session lists, a Finish button                          |
| **[Agent sessions](./areas/agent-sessions.md)** | Returning       | See where time, tokens and money went; find slow or failing calls | Explaining why                            | Advice, charts beyond bars, live updates                                           |
| **[Harnesses](./areas/harnesses.md)**           | Tending         | Compare skills and instruction files across machines; read one    | Editing or installing                     | Sizes, versions, fingerprints, MCP details, any action that opens a harness folder |
| **[Memory](./areas/memory.md)**                 | Returning       | Read a memory; decide the few proposals that need a person        | Curating by hand                          | Editing, chat, agent launch, automatic finish                                      |
| **[Canvases](./areas/canvases.md)**             | Making          | Arrange cards; draw boxes; talk to an agent about one card        | Presenting finished documents             | Shift+number shortcuts, menus in the chat header, hand editing of prototypes       |
| **[Sketchpad](./areas/sketchpad.md)**           | Making          | Draw now; find the drawing again                                  | Agents                                    | A Save button, agent commands, multiple sketchpads                                 |
| **[Prompts](./areas/prompts.md)**               | Making          | Assemble one image prompt from library fragments; copy it         | Curating the library or generating images | A library editor, generation controls, saved prompt history                        |

## Anchor journeys

Walk the ones a change touches, in an isolated instance with synthetic artifacts, from the
stated start.

### 1. Inspecting: judge what the agent just published

Start: three tabs open, one selected. Publish an HTML artifact and a revision of an open one.

| Step | What they do                                  | Where they might get stuck                                         |
| :--- | :-------------------------------------------- | :----------------------------------------------------------------- |
| 1    | Notice the arrival without losing their place | Selection jumps; the blue dot is too small or too dim to notice    |
| 2    | Select the new tab                            | Title cut too short to recognise; the dot stays after reading      |
| 3    | Read and use the artifact at full size        | Frame texture or motion pulls the eye; chrome restyles the page    |
| 4    | Keep it permanently                           | The bolt is not recognised as the keep control without its tooltip |

### 2. Returning: find one tab and clear the rest

Start: fourteen active tabs, more than fit; six in Trashcan, one expiring within a day.

| Step | What they do                             | Where they might get stuck                                            |
| :--- | :--------------------------------------- | :-------------------------------------------------------------------- |
| 1    | Open the drawer and type part of a title | Counter and list disagree; search loses focus                         |
| 2    | Trash several temporary tabs             | A drag target is unclear; a tab with unsaved edits refuses silently   |
| 3    | Open Trashcan and restore one            | Remaining time unreadable; restored tab lands somewhere unexpected    |
| 4    | Empty Trashcan                           | The interlock is not understood; the red button looks pressable early |

### 3. Steering: follow an agent into a folder

Start: an agent on a remote runs `folder select FILE --lines 212-218`.

| Step | What they do                    | Where they might get stuck                                        |
| :--- | :------------------------------ | :---------------------------------------------------------------- |
| 1    | Open the unread Folder tab      | Cannot tell the remote's folder from a local one                  |
| 2    | Read the marked lines           | The mark is too faint on the code surface, or scrolls out of view |
| 3    | Make a small edit and save      | Conflict with a change on the remote offers no clear choice       |
| 4    | Copy the path back to the agent | The remote is offline and the tab looks empty rather than offline |

### 4. Tending: pair a remote and apply an update

Start: an update is built; one remote is offline with queued publications.

| Step | What they do                      | Where they might get stuck                               |
| :--- | :-------------------------------- | :------------------------------------------------------- |
| 1    | Open Settings and search "remote" | Sections stay collapsed; a state shown without words     |
| 2    | Paste a pairing URL and pair      | Error does not say what a pairing URL looks like         |
| 3    | See per-remote update progress    | Progress and connection status read as one thing         |
| 4    | Restart to update                 | More than one yellow button; restart loses unsaved input |
