# Settings

> - **Job:** Product decisions for the Settings dialog and its sections.
> - **Read when:** You change Settings, a section in it, or how a setting saves.
> - **Does not hold:** General component, token or copy rules ([system.md](../system.md)). Changing a decision here needs the owner's approval ([index.md](../index.md#the-decision-rule)).

## Primary persona and jobs

**Primary:** Tending ([journeys.md](../journeys.md#areas-and-what-they-leave-out)).

**Jobs:** Find one setting by search. See the state of updates, remotes and tools. Recover
from a failure without leaving the dialog.

## Decisions

### The dialog

- **A large bolted plate using most of the window height,** opened with search focused and
  every section collapsed. Each section head shows its name and a one-line description;
  state appears inside the open section. _Why:_ a setting is found by search, not by browsing.
- **Search opens matching sections; clearing it returns to the overview.** Search and the
  close button stay visible while sections scroll. Empty results offer Clear search and return
  focus to the field. Fields keep unsaved input when collapsed or filtered out.
- **Movable and resizable.** Drag the head to move and the edges or corners to resize; the
  grip and resize control take arrow keys, Shift for larger steps. It stays inside the window
  and keeps its size and position for the app session.
- **There is no Save button for the dialog.** Levers apply at once. Retrospectives uses
  checkboxes and Save settings to apply the section's changes together. A typed key saves with
  Save key.
- **No Appearance section.** Scope has one look.
- **Fixed values are flush text.** A provider or model with one supported value is never drawn
  in a well or a select.

### Keys and credentials

- **OpenRouter is its own section for the shared key,** usable while voice generation is off.
  Saving clears the input; a saved secret is never displayed, only its presence with replace
  and remove. Removing it affects every feature that uses it.
- **Scope reads the key only when needed:** generation, billing lookup, key changes, or when
  the section opens, including through search. Startup, collapsed sections and unrelated
  changes do not touch credentials.
- **The section names where the key is stored:** macOS Keychain, Windows DPAPI or session
  only. Credential errors stay visible with Retry key access while the rest of Settings works.
- **Voice generation is off by default.** A lever beside the fixed name, with On or Off beside
  it. Turning it off keeps the key. The section shows the fixed model and voice as text and
  says requests may incur a charge.

### Updates and tools

- **Installed apps check for updates when opened and build in the background.** A prepared
  update offers Restart to update without taking over the artifact, through the normal
  save-before-quit flow. A failed build keeps the current app and shows details with Retry;
  a pending build offers Cancel. Checkout launches say automatic updates need installation.
- **Agent tools has separate CLI and skill actions,** each with pending, installed and failed
  states and a removal action. The installed skill action is Repair skill. Removed skills stay
  removed across updates. Separate installations are never touched; their path and recovery
  steps are shown.
- **Signing certificate appears on macOS only.** It connects an existing certificate by name
  or fingerprint, builds a copy and offers Restart to apply. Disconnecting never removes a
  certificate from Keychain. It names the Scope Credentials helper and explains Always Allow.### Remotes
- **Pairing accepts a pasted URL, shows the destination before pairing, and clears the input
  after saving.** Stored credentials are never displayed.
- **Each remote shows connection and update as separate lines of words,** with Update details
  to open when the update produced output.
- **Enabled remotes connect at startup and reconnect after a drop.** Disconnect persists until
  Connect is chosen. Remove remote revokes access on the hub; if the hub is unreachable Scope
  keeps a disconnected record with a retryable error.
- **Paired hubs buffer publications for up to 48 hours, capped at 50 tabs.** Settings does not
  show what is queued. Conflicts never overwrite newer desktop content.
- **The desktop updates connected remotes to its own version after it restarts.** Failures
  offer Retry update without interrupting the workspace. Skill errors stay visible with the
  conflicting path and recovery commands.
- **Remote and pairing errors never block the workspace.**

### Card chat, memory and retrospectives

- **Card chat is off until its lever is on,** then offers Program, Model, Reasoning and Speed.
  Program lists only installed programs; Reasoning and Speed are omitted when the model offers
  no choice. Each change saves at once and applies from the next message
  ([canvases.md](./canvases.md)).
- **Memory settings hold every memory and sync control;** Librarian only shows status
  ([memory.md](./memory.md)). Weekly dreaming reminders start on and can be turned off.
- **Retrospective settings list this machine and paired remotes automatically.** Machines are
  added only through Remotes. Memory suggestions default off ([retrospectives.md](./retrospectives.md)).## Left out
- **Theme, accent or density options.** One look.
- **A dialog-wide Save or Apply.** Each section saves its own changes.
- **Displaying a stored secret.** Presence is enough to manage it.
