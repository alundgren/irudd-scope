# Tests and fixtures

Read [development](../docs/development.md#validation-and-tests) before running
or adding tests. Use `vite-plus/test` and synthetic data.

`vp run test` and `vp run ready` run both the `standard` suite (`tests/*.test.ts`)
and the `ui` jsdom suite (`tests/ui/**/*.test.{ts,tsx}`). Use `vp run test:ui` to
run only the fast jsdom UI tests. The separate `vp run test:remote-updates` suite
runs only after direct changes to remote update logic. Follow the root rule for
this trigger. Do not run it for unrelated changes or add it to `ready`.

- `tests/ui/` runs in jsdom with `@ui-sdk/core/testing` (`mount`, `checkPattern`,
  `checkServer`, `checkDirection`), `@testing-library/react`, and `createAgent`
  for fast UI control, custom primitive, and screen-wiring tests.
- `artifacts.test.ts` covers CLI publication, discovery, the HTTP API, and hub
  forwarding. `artifact-storage.test.ts` covers the artifact database. `lifecycle.test.ts`
  checks tab ownership, publication races, cache convergence, and process crashes.
- `maintenance.test.ts` checks scheduling, interruption, and disk reclamation.
- `desktop-storage.test.ts` and `credentials.test.ts` cover preferences, drafts,
  and credential failures.
- `desktop.test.ts`, `workspace.test.ts`, `folder-edit.test.ts`,
  `canvas-prototype-runtime.test.ts`, `memory-viewer.test.ts`, `harnesses-local.test.ts`,
  and `sessions-local.test.ts` exercise real Electron through `desktop-fixture.ts`.
- `tab-events.test.ts` checks group routing and subscription cleanup through the tab event API.

Use fixtures for isolated profiles, discovery, and ports. Keep live provider
calls and native Keychain access out of standard and UI tests. Close processes
and stores and remove temporary files even when assertions fail.

Derive expected values from intended behavior and contracts. Do not add tests
just to preserve private implementation details, prose, or incidental file names.
