# Card chat

Card chat runs an agent conversation beside a canvas card or standalone app tab
and is registered in `../plugins/registry.main.ts`.

- Its panel is a separate web view with its own page and preload (`preload.ts`),
  because published pages can reach anything the workspace preload offers. Never
  add chat operations to `../preload.ts` or `../bridge.ts`; the workspace page
  only reports where the panel goes, and Settings only reads the programs'
  models and saves the choice. Main checks every chat call comes from the chat
  view.
- Agents change cards only through `card-tools.ts`, which commits through the
  store like any other change. `claude.ts`, `codex.ts`, and `harness.ts` never
  name a card type's tools; tool definitions are injected through
  `findCardTools` and `extraTools` from `../plugins/registry.main.ts`.
- Keep `card-chat/` free of imports from `../plugins/<name>/**` and
  `../plugins/registry*`; only shared plugin API/event types (`../plugins/main-api.ts`,
  `../plugins/api.ts`, `../plugins/events.ts`) are allowed.
