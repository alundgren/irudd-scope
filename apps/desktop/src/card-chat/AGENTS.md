# Card chat

Card chat runs an agent conversation beside a canvas board, canvas card, or
standalone app tab and is registered in `../plugins/registry.main.ts`.

- Board chat (`cardId = "board"`) is paired-only (T3 Code agents): never start
  a local Claude/Codex harness or create a working folder for `"board"`, and
  enforce paired-only in main (`scope:chat-layout`, `fromChatView`, `state`,
  `send`). Persisted board chats live in dedicated `canvas_board_chat` and
  `canvas_board_chat_images` tables referencing `canvas_boards(tab_id)`.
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
