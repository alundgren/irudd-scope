# Shared desktop capabilities

`apps/desktop/src/capabilities/` owns the capability registry, shared external-link and floating-window helpers, main-process capability enforcement, and the `@scope/app` frame SDK. It lives outside `plugins/` so `plugins/app/`, `plugins/github-workspace/`, and `plugins/pull-requests/` share code without cross-plugin imports.

- `registry.ts` registers capabilities (`id`, `label`, `description`, `defaultOn`, `requires`) and pure dependency helpers (`resolveTransitiveRequires`, `findEnabledDependents`, `planCapabilityEnable`, `planCapabilityDisable`).
- `contract.ts` defines validated IPC and store contracts without React, Electron, or SQLite imports.
- `external-links.ts` owns HTTP(S)-only URL validation (no embedded credentials, max 8,192 chars), burst rate limiting, srcdoc frame lookup, and the `will-frame-navigate` watcher (`redirect-http` for `github-workspace`/`pull-requests`, `block-all` for sandboxed `app` frames).
- `window-content.ts`, `content-window.tsx`, and `content-window.css` own shared floating-window rendering and JSON context validation (`windowJSON`, 64 KiB / 32-level depth cap, 8-window limit). `appWindowRequest` accepts only saved app screen names and rejects raw HTML.
- `service.ts` enforces frame registration, main-owned grants in `library/app-capability-store.ts`, Option A external-link confirmation during active agent turns, rate limits, and activity logging to `app_capability_log`.
- `app-sdk.ts` is bundled into `dist/ui-sdk/app.js` and mapped as `@scope/app` in `prototype/assemble.ts`. It intercepts `#hash` anchor scrolling, `<a href>` clicks, and `window.open` inside sandboxed frames, and returns clean preview stubs when `preview` mode is active.
