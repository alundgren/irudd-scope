# Canvases and T3 Code Paired Chat

Agents in T3 Code can create canvases, author **Boxes and arrows** diagrams and interactive **UI Prototype** cards, visually inspect their rendered PNGs, and pair a dedicated T3 Code subagent directly with a Scope card's **Chat** panel using a T3 Code thread webhook.

Run `irudd-scope canvas guide` or `irudd-scope chat guide` for exact validated JSON schemas — never hunt through Scope's source code for schemas.

## 1. Create a Canvas + Cards

```bash
# Create a permanent canvas tab
irudd-scope canvas create --title "Pairing proposal"
# -> { "type": "created", "tabId": "..." }

# Add a Boxes and arrows card and a UI Prototype card
irudd-scope canvas add-card TAB_ID --type boxes --title "Architecture flow" --open
irudd-scope canvas add-card TAB_ID --type prototype --title "Interactive mockup"

# Arrange cards neatly on the board
irudd-scope canvas arrange TAB_ID
```

## 2. Build a High-Fidelity Boxes Diagram

Pass a JSON array (or JSON file path) to `canvas edit`, then `canvas read --output-png` to inspect the rendered PNG. Coordinates snap to a 20-unit grid (`y` grows downward). Use `ref` on added items and reference them as `$ref` in later items of the same call.

- `add_section`: `{ "action": "add_section", "ref": "s1", "text": "T3 CODE", "x": 0, "y": 0, "w": 460, "h": 280, "title": 0.08, "tone": "blue" }`
- `add`: `{ "action": "add", "ref": "b1", "text": "Title\nSubtitle", "kind": "box|database|queue|circle|diamond|note", "tone": "teal|blue|brass|rust|chalk", "align": "top|center", "layer": "front|back", "x": 20, "y": 60, "w": 180, "h": 120 }`
  - Multi-line `text` renders line 1 as a bold title and remaining lines as quieter detail.
  - Use `align: "top"` on an outer box when nesting an inner `layer: "front"` box inside it.
  - Use `kind: "note"` for borderless captions/footers.
- `connect`: `{ "action": "connect", "from": "$b1", "to": "$b2", "label": "calls", "tone": "blue", "dashed": false, "arrowStart": false, "arrowEnd": true, "fromAnchor": { "rx": 1, "ry": 0.3 }, "toAnchor": { "rx": 0, "ry": 0.3 } }`
  - Omitting `fromAnchor`/`toAnchor` automatically separates parallel connectors between the same two boxes so bidirectional arrows never collide.
- `update` / `remove`: update fields on any box, section, or connector by `id` (`null` clears optional fields like `tone`), or remove by `id`.

```bash
irudd-scope canvas edit TAB_ID CARD_ID changes.json
irudd-scope canvas read TAB_ID CARD_ID --output-png /tmp/diagram.png
```

## 3. Build an Interactive UI Prototype Card (Fast Plain-File Path)

Write one normal, unescaped HTML file (with inline `<style>` and `<script>`), then load and render it in a single command — no JSON escaping required:

```bash
irudd-scope canvas set-prototype TAB_ID PROTO_CARD_ID \
  --file /tmp/mockup.html \
  --color-scheme dark \
  --viewport desktop \
  --output-png /tmp/mockup.png
```

You can also pass separate `--html`, `--css`, and `--js` files, or use `canvas edit` directly for multi-screen or incremental `patch` edits.

To run an offscreen inspection (check for script errors or simulate clicks):

```bash
# Inspect without clicks (pass {} — never {"steps":[]})
irudd-scope canvas extra TAB_ID PROTO_CARD_ID inspect_prototype '{}' --output-png /tmp/inspect.png

# Inspect with interactive clicks
irudd-scope canvas extra TAB_ID PROTO_CARD_ID inspect_prototype '{"steps":[{"click":"#toggle"}]}' --output-png /tmp/inspect.png
```

## 4. Pair a T3 Code Subagent with Scope Chat (No Polling Loops)

Never use CLI polling/wait loops. When running in T3 Code on the same machine as Scope, pair directly with your T3 Code thread (`T3CODE_THREAD_ID` is auto-detected by `irudd-scope chat pair`):

1. **Main agent in T3 Code** spawns a subagent with `delegate_task` (giving it the repo context, the main thread ID so it can relay decisions back via `t3_thread_send`, and the canvas/diagram/mockup brief).
2. **Subagent** pairs with the whole canvas (`board`), a specific card (`CARD_ID`), or a standalone app (`app`) in one command — no scheduled task or webhook needed:

```bash
# Pair with a whole canvas (shows on the board AND carries into any unpaired card on that canvas)
irudd-scope chat pair TAB_ID board --label "Canvas subagent"

# Or pair with one specific card or standalone app tab
irudd-scope chat pair TAB_ID CARD_ID --label "Architecture subagent"
```

- `chat pair` reads `T3CODE_THREAD_ID` automatically (or pass `--thread-id SUBAGENT_THREAD_ID`).
- Only for **remote / T3 Connect** pairing (when T3 Code is on another machine), create a T3 Code webhook (`schedule_task` with `schedule: { type: "webhook" }`, `bindToCurrentThread: true`, `sendMode: "auto"`) and pass `--webhook-url "WEBHOOK_URL"`.

3. **Subagent** posts an opening message (and finishes its initial turn if it already edited the canvas or card):

```bash
irudd-scope chat post TAB_ID board "Paired from T3 Code. Ask about this canvas or its cards."
irudd-scope chat finish TAB_ID board
```

Then **stop and go idle**. Do not poll or wait. 4. **When the person replies in Scope**, Scope Desktop actively pushes the message to your T3 Code thread via `~/.t3/bin/t3 thread send --json <threadId> -` (or POSTs JSON to `webhookUrl` if remote), waking your thread for a new turn with:

- `sessionId`, `tabId`, `cardId` (`"board"`, a card ID, or `"app"`), `turnId`, optional `openCard` (`{ cardId, type, title }`, when paired to `"board"` while the person has a card open), the message text, and any attached `images` (`[{ id, mediaType, name? }]`). Fetch any attached image with `irudd-scope chat read-image TAB_ID CARD_ID IMAGE_ID --output FILE`.

5. **Subagent responds**:
   - Optionally report tool activity with `irudd-scope chat tool ...`.
   - Apply canvas/card edits with `irudd-scope canvas add-card`, `arrange`, `edit`, or `set-prototype`, passing `--turn-id TURN_ID` so multi-card and board edits group under **Undo turn** for that turn.
   - Post the reply to the paired target (always `board` for a canvas pairing, even when `openCard` is present) with `irudd-scope chat post TAB_ID board "..." --session SESSION_ID` and close the turn with `irudd-scope chat finish TAB_ID board --session SESSION_ID --turn-id TURN_ID`.
   - `TURN_ID` is the `turnId` from the message. Scope refuses to finish a turn that already ended.
   - Relay agreed specs or decisions back to the main T3 Code thread using `t3_thread_send`.
6. **When done**, unpair cleanly with `irudd-scope chat unpair TAB_ID board` (or `CARD_ID`).
