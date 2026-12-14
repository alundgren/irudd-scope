# Working in irudd-scope

Scope lets coding agents publish artifacts for a human to inspect in a desktop app on macOS or Windows 11 x64. The desktop owns persistent artifacts. Direct publishing requires Scope to be running on an awake computer. The optional paired hub forwards requests through a connection opened by the desktop and persists opted-in publications before delivery regardless of desktop connection state. It persists configuration, credential hashes, up to 50 pending tabs, and up to 1,000 recently observed artifact metadata records in SQLite. Pending tabs and saved metadata expire after 48 hours. Saved revisions allow offline updates without overwriting newer desktop content. Delivered artifacts belong to the desktop. Optional memory sync keeps a personal irudd-okf repository on GitHub in sync on the desktop and each paired remote, using each machine's own `gh` login.

## Work in the relevant area

Read the `AGENTS.md` files on the path to the files you change. Start searches
in the affected area and expand to callers and contracts as needed. Add local
instructions only when an area has distinct ownership or rules, and write
only what differs from its parents.

| Area                             | Responsibility                                                        |
| -------------------------------- | --------------------------------------------------------------------- |
| `apps/desktop/src/library/`      | Artifact HTTP API, discovery, and SQLite tab content storage.         |
| `apps/desktop/src/capabilities/` | Shared capability registry, enforcement, external links, and windows. |
| `apps/desktop/src/plugins/`      | Built-in tab views, state contracts, and main-process handlers.       |
| `apps/desktop/src/workspace/`    | Tab lifecycle, groups, event routing, and workspace navigation.       |
| `apps/desktop/src/renderer/`     | Renderer startup, shared controls, settings, and design tokens.       |
| `apps/desktop/src/`              | Electron lifecycle, named IPC, desktop preferences, and credentials.  |
| `apps/hub/`                      | Optional authenticated forwarding to the desktop.                     |
| `packages/cli/`                  | File detection, provenance, and publication commands.                 |
| `packages/sqlite/`               | SQLite shrinking and maintenance scheduling.                          |
| `packages/memory-sync/`          | Personal memory repository clone, git sync, and irudd-okf upgrades.   |
| `packages/folder/`               | Folder tab file access, containment, ignore rules, and watching.      |
| `packages/harnesses/`            | Read-only coding agent harness detection and scanning.                |
| `packages/sessions/`             | Read-only T3 Code history and harness log reading for Agent sessions. |
| `packages/protocol/`             | Shared validated artifact contracts and HTTP client.                  |
| `tests/`                         | User journeys, integration tests, and synthetic fixtures.             |
| `tools/`                         | Development commands and test process setup.                          |

Read documents for the task that needs them:

- High-level system topology, package boundaries, and security invariants: [architecture](docs/architecture.md).
- Setup, running code, dependencies, tests, lint, or format: [development](docs/development.md).
- Data locations, backup, or import compatibility: [storage](docs/storage.md).
- Artifact API changes: [protocol](packages/protocol/README.md).

These files contain the repository's rules. Use `gh` for GitHub work and load
`github-use` when available.

## UI work

| Task                                                                   | Read                                                                                                            |
| :--------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------- |
| Deciding scope, what goes on a screen or in shared chrome, what to cut | [docs/design/journeys.md](docs/design/journeys.md)                                                              |
| Building or styling anything people see, or writing UI copy            | [docs/design/system.md](docs/design/system.md)                                                                  |
| Changing one area                                                      | [docs/design/system.md](docs/design/system.md) and that area's file in [docs/design/areas/](docs/design/areas/) |
| Reviewing a UI change                                                  | [docs/design/review.md](docs/design/review.md)                                                                  |
| Changing the design guidance itself                                    | [docs/design/index.md](docs/design/index.md)                                                                    |

Don't add or change a decision in `docs/design/` in the same change as the code it covers
without the owner's explicit approval ([the decision rule](docs/design/index.md#the-decision-rule)).
If the code needs a decision changed, leave the decision and flag the conflict.

After a UI change, run `vp run check` and the tests for the changed code, then get one review
from a subagent or new session given only the diff and `docs/design/review.md`, which names the other files to
read. If you can't, say so in the change description.

## Project rules

- Define shared artifact contracts once in `packages/protocol`. Desktop-only IPC, settings, and Sketchpad contracts stay in desktop. Keep storage and transport details with their owner. Validate external input before use.
- Keep dependencies directed toward shared contracts. Desktop and CLI must not import hub internals. Split modules for actual responsibilities, not speculative reuse.
- Use the same domain names in folders, code, docs, and diagrams. Name modules for their data or work. Rename callers and documentation together; preserve compatibility for persisted fields and public commands. When moving or renaming an internal module, update all callers and delete the old file immediately; never leave re-export shims or `export *` forwarding stubs behind.
- Prefer direct code and small public APIs. Use Effect for validated contracts and work where explicit errors, cancellation, or resource ownership help.
- While working, run `vp run check` and the tests for the code you change. Run `vp run ready` once, locally, when you consider the change complete. Rerun the full suite only after it fails; later edits need only `vp run check` and their affected tests. Keep test and validation jobs out of CI. Do not install validation hooks.
- `ready` runs the standard test suite. Run `vp run test:remote-updates` only after direct changes to remote update logic. That suite is excluded from routine validation; shared infrastructure, documentation, and test-selection changes alone do not require it.
- Use Conventional Commit format for commit subjects and pull request titles: `type: description` or `type(scope): description`, for example `docs: require conventional commit titles`. Use `feat` for features, `fix` for bug fixes, and an appropriate type such as `docs`, `refactor`, `test`, `build`, `ci`, or `chore` for other changes. Mark breaking changes with `!` before the colon and explain them in the commit body and PR description. The PR title must describe the full change.
- Use Vite+ for development commands and package scripts: `vp install`, `vp add`, `vp run`, `vp exec node`, `vp exec`, and `vp dlx`. Do not substitute direct `node`, `npm`, `npx`, or `pnpm` commands where Vite+ supports the operation. A shipped executable's Node shebang and tests reusing `process.execPath` are runtime requirements, not development command alternatives.
- Test observable behavior rather than private implementation details. Use the `ui` jsdom suite (`tests/ui/`, `vp run test:ui`) with `@testing-library/react`, `@ui-sdk/core/testing`, and `createAgent` for fast UI control, primitive, and wiring tests, and keep the `standard` Electron/CLI/HTTP suite (`tests/`) for real-browser, iframe, IPC, storage, and end-to-end journeys. Standard and UI tests must need no credentials, live models, or production data.
- Never commit credentials or publish personal artifacts. Provider keys belong to the desktop main process. Published HTML is trusted agent output; allow scripts, external resources, and browser interactions without an iframe sandbox or injected content policy.
- Persist Scope-owned data in SQLite, including artifact bytes, ordinary settings, and workspace preferences. Store Mac credentials directly in Keychain and Windows credentials encrypted with DPAPI in `desktop.db`. Never store plaintext provider credentials in SQLite. The private CLI discovery file retains the publishing endpoint and token. Linux development credentials stay in memory. Do not add filesystem blob stores, JSON settings files, or renderer localStorage persistence. Explicit imports and exports remain files.
- Explain current behavior and necessary operating limits in durable docs. Put unimplemented proposals, work-item references, progress, and review evidence in issues or review artifacts outside tracked documentation. Do not keep prototype instructions or superseded alternatives beside current guidance.
- Comments explain non-obvious reasons or constraints. Do not narrate implementation work or repeat what the code does. Keep formatting choices in the formatter and lint configuration.
- Use direct names for the actual component, data, or behavior. Avoid abstract architectural metaphors. Do not use `seam`, `spine`, `shape`, `load-bearing`, or `blast radius` in new writing or identifiers, except required external names or literals.

Propose changes to recorded ownership, dependencies, or persisted contracts before implementing them. Routine implementation choices within these rules do not require approval.
