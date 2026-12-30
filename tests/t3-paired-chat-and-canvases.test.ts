import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vite-plus/test";
import { desktopFixture } from "./desktop-fixture.ts";

type WebhookHit = {
  headers: IncomingMessage["headers"];
  rawBody: string;
  body: Record<string, unknown>;
};

async function startMockWebhookServer() {
  const hits: WebhookHit[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    hits.push({
      headers: req.headers,
      rawBody,
      body: JSON.parse(rawBody) as Record<string, unknown>,
    });
    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Mock webhook server has no port.");
  return {
    url: `http://127.0.0.1:${addr.port}/t3/webhook/subagent-1`,
    hits,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("T3 Code paired chat, canvas creation, diagram, and prototype CLI workflow", () => {
  test("creates a canvas with a Boxes diagram and UI Prototype, pairs via signed webhook with local chat off, edits with Undo turn, stops, and unpairs", async () => {
    const webhook = await startMockWebhookServer();
    const fixture = await desktopFixture();
    const secret = "test-t3-webhook-secret-9f8e7d";
    const application = await fixture.launch();
    const page = await application.firstWindow();
    const cli = async (args: string[]) => (await fixture.cli(...args)).stdout;

    try {
      const { directory } = fixture;
      await page.getByRole("main").waitFor();

      // Confirm local card chat is OFF by default.
      const settings = await page.evaluate(() => window.scope.settings());
      expect(settings.cardChatEnabled).toBe(false);

      // 1. Create a new Canvas tab via CLI.
      const createdCanvas = JSON.parse(
        await cli(["canvas", "create", "--title", "T3 Pairing Architecture"]),
      ) as { type: string; tabId: string; title: string };
      expect(createdCanvas.type).toBe("created");
      expect(createdCanvas.title).toBe("T3 Pairing Architecture");
      const tabId = createdCanvas.tabId;

      await page.getByRole("tab", { name: "T3 Pairing Architecture" }).waitFor();

      // 2. Add a Boxes diagram card (opened immediately) and a UI Prototype card.
      const boxesCard = JSON.parse(
        await cli([
          "canvas",
          "add-card",
          tabId,
          "--type",
          "boxes",
          "--title",
          "Pairing Flow",
          "--open",
        ]),
      ) as { type: string; cardId: string; cardType: string };
      expect(boxesCard.type).toBe("card-added");
      expect(boxesCard.cardType).toBe("boxes");

      const protoCard = JSON.parse(
        await cli([
          "canvas",
          "add-card",
          tabId,
          "--type",
          "prototype",
          "--title",
          "Scope UI Mockup",
        ]),
      ) as { type: string; cardId: string; cardType: string };
      expect(protoCard.type).toBe("card-added");
      expect(protoCard.cardType).toBe("prototype");

      const arranged = JSON.parse(await cli(["canvas", "arrange", tabId])) as {
        type: string;
        count: number;
      };
      expect(arranged).toMatchObject({ type: "arranged", count: 2 });

      // 3. Build the high-fidelity Boxes diagram (sections, tones, bidirectional arrows, note) and render PNG.
      const boxesEdit = JSON.parse(
        await cli([
          "canvas",
          "edit",
          tabId,
          boxesCard.cardId,
          JSON.stringify([
            {
              action: "add_section",
              ref: "t3",
              text: "T3 CODE",
              x: 0,
              y: 0,
              w: 440,
              h: 240,
              title: 0.06,
              tone: "blue",
            },
            {
              action: "add_section",
              ref: "scope",
              text: "SCOPE DESKTOP",
              x: 520,
              y: 0,
              w: 280,
              h: 240,
              title: 0.08,
              tone: "brass",
            },
            {
              action: "add",
              ref: "main",
              text: "Main Agent\nCoding thread",
              x: 20,
              y: 60,
              w: 160,
              h: 120,
            },
            {
              action: "add",
              ref: "sub",
              text: "Subagent\nRepo + Scope CLI",
              tone: "blue",
              x: 240,
              y: 60,
              w: 180,
              h: 140,
            },
            {
              action: "add",
              ref: "panel",
              text: "Card + Chat\nBoxes · Prototype",
              tone: "brass",
              x: 560,
              y: 60,
              w: 200,
              h: 120,
            },
            {
              action: "add",
              ref: "caption",
              kind: "note",
              text: "No CLI polling · Wakes instantly on Send",
              x: 160,
              y: 260,
              w: 460,
              h: 40,
            },
            { action: "connect", from: "$main", to: "$sub", label: "1. Spawn" },
            {
              action: "connect",
              from: "$sub",
              to: "$main",
              label: "Relay back",
              tone: "teal",
            },
            {
              action: "connect",
              from: "$sub",
              to: "$panel",
              label: "2. Pair / Reply",
              tone: "blue",
            },
            {
              action: "connect",
              from: "$panel",
              to: "$sub",
              label: "3. Webhook",
              tone: "rust",
            },
          ]),
        ]),
      ) as { type: string; ok: boolean; changes?: string[] };
      expect(boxesEdit.ok).toBe(true);
      expect(boxesEdit.changes?.length).toBeGreaterThanOrEqual(8);

      const diagramPng = join(directory, "diagram.png");
      const diagramRead = JSON.parse(
        await cli(["canvas", "read", tabId, boxesCard.cardId, "--output-png", diagramPng]),
      ) as { ok: boolean; pngFile?: string; text: string };
      expect(diagramRead.ok).toBe(true);
      expect(diagramRead.pngFile).toBe(diagramPng);
      expect(existsSync(diagramPng)).toBe(true);
      expect((await readFile(diagramPng)).byteLength).toBeGreaterThan(500);

      // 4. Build an interactive UI Prototype card from one plain HTML file via `canvas set-prototype` and verify PNG + inspect_prototype.
      const mockupHtml = join(directory, "mockup.html");
      await writeFile(
        mockupHtml,
        `<!doctype html><html><head><title>Paired Mockup</title><style>main{padding:24px;font-family:system-ui}</style></head><body><main><h1>T3 Code · Paired Chat</h1><button id="toggle">Switch state</button><p id="status">Paired</p></main><script>document.getElementById("toggle")?.addEventListener("click",()=>{const el=document.getElementById("status");if(el)el.textContent="Working";});</script></body></html>`,
      );
      const protoPng = join(directory, "prototype.png");
      const protoSet = JSON.parse(
        await cli([
          "canvas",
          "set-prototype",
          tabId,
          protoCard.cardId,
          "--file",
          mockupHtml,
          "--color-scheme",
          "dark",
          "--viewport",
          "desktop",
          "--output-png",
          protoPng,
        ]),
      ) as { ok: boolean; pngFile?: string };
      expect(protoSet.ok).toBe(true);
      expect(protoSet.pngFile).toBe(protoPng);
      expect(existsSync(protoPng)).toBe(true);
      expect((await readFile(protoPng)).byteLength).toBeGreaterThan(500);

      const inspected = JSON.parse(
        await cli([
          "canvas",
          "extra",
          tabId,
          protoCard.cardId,
          "inspect_prototype",
          JSON.stringify({ steps: [{ click: "#toggle" }] }),
        ]),
      ) as { ok: boolean; text: string };
      expect(inspected.ok).toBe(true);

      // 5. Pair the T3 Code subagent with the open Boxes card (even though local cardChatEnabled is false!).
      const paired = JSON.parse(
        await cli([
          "chat",
          "pair",
          tabId,
          boxesCard.cardId,
          "--label",
          "Architecture subagent",
          "--webhook-url",
          webhook.url,
          "--webhook-secret",
          secret,
          "--thread-id",
          "thread-sub-1",
        ]),
      ) as { type: string; session: { sessionId: string; label: string } };
      expect(paired.type).toBe("paired");
      expect(paired.session.label).toBe("Architecture subagent");

      // Post opening greeting from the subagent.
      await cli([
        "chat",
        "post",
        tabId,
        boxesCard.cardId,
        "Paired from T3 Code. Ask about this diagram or ask for changes.",
        "--session",
        paired.session.sessionId,
      ]);

      // Select the canvas tab in Scope so the paired Chat WebContentsView mounts and displays.
      await page.getByRole("tab", { name: "T3 Pairing Architecture" }).click();
      await expect
        .poll(() => application.windows().find((win) => win.url() === "scope://app/chat.html"), {
          timeout: 15_000,
        })
        .toBeTruthy();
      const chat = application.windows().find((win) => win.url() === "scope://app/chat.html")!;

      await expect
        .poll(() => chat.evaluate(async () => (await window.scopeChat.state()).paired?.label), {
          timeout: 15_000,
        })
        .toBe("Architecture subagent");
      await chat.getByText("T3 Code · Architecture subagent").waitFor();
      await chat.getByText("Paired from T3 Code.", { exact: false }).waitFor();

      // 6. Person sends a message in Scope -> signed webhook POST fires immediately!
      const field = chat.getByLabel("Message", { exact: true });
      await expect.poll(() => field.isEnabled()).toBe(true);
      await field.fill("Add a Session Store box");
      await field.press("Enter");

      await expect.poll(() => webhook.hits.length, { timeout: 10_000 }).toBe(1);
      const msgHit = webhook.hits[0]!;
      expect(msgHit.body).toMatchObject({
        event: "message",
        sessionId: paired.session.sessionId,
        tabId,
        cardId: boxesCard.cardId,
        text: "Add a Session Store box",
      });
      const expectedSig = `sha256=${createHmac("sha256", secret).update(msgHit.rawBody, "utf8").digest("hex")}`;
      expect(msgHit.headers["x-scope-signature-256"]).toBe(expectedSig);

      // 7. Subagent logs tool activity, edits the card, posts reply, and finishes the turn -> Undo turn works!
      await cli([
        "chat",
        "tool",
        tabId,
        boxesCard.cardId,
        "--tool-id",
        "edit-1",
        "--name",
        "edit_diagram",
        "--detail",
        "Added Session Store",
        "--state",
        "done",
      ]);
      const addStore = JSON.parse(
        await cli([
          "canvas",
          "edit",
          tabId,
          boxesCard.cardId,
          JSON.stringify([
            {
              action: "add",
              ref: "store",
              text: "Session Store\nSQLite TTL",
              kind: "database",
              tone: "teal",
              x: 560,
              y: 220,
              w: 180,
              h: 80,
            },
          ]),
        ]),
      ) as { ok: boolean };
      expect(addStore.ok).toBe(true);

      await cli([
        "chat",
        "post",
        tabId,
        boxesCard.cardId,
        "Added Session Store and relayed the change to the main agent.",
      ]);
      await cli([
        "chat",
        "finish",
        tabId,
        boxesCard.cardId,
        "--turn-id",
        String(msgHit.body.turnId),
      ]);

      const undoBtn = chat.getByRole("button", { name: "Undo turn" });
      await undoBtn.waitFor();
      await undoBtn.click();
      await chat.getByText("Undone").waitFor();

      const afterUndo = JSON.parse(await cli(["canvas", "read", tabId, boxesCard.cardId])) as {
        text: string;
      };
      expect(afterUndo.text).not.toContain("Session Store");

      // 8. Stop button delivers `stop` event to webhook.
      await field.fill("Start a long check");
      await field.press("Enter");
      await expect.poll(() => webhook.hits.length, { timeout: 10_000 }).toBe(2);
      await chat.getByRole("button", { name: "Stop" }).click();
      await expect.poll(() => webhook.hits.length, { timeout: 10_000 }).toBe(3);
      expect(webhook.hits[2]!.body).toMatchObject({
        event: "stop",
        sessionId: paired.session.sessionId,
      });

      // 9. Verify webhook URL and secret are NEVER written to scope.db!
      const db = new DatabaseSync(join(directory, "desktop", "artifacts", "scope.db"), {
        readOnly: true,
      });
      try {
        const rows = db
          .prepare("SELECT items, harness, harness_session FROM canvas_chat")
          .all() as Record<string, unknown>[];
        const serialized = JSON.stringify(rows);
        expect(serialized).not.toContain(secret);
        expect(serialized).not.toContain(webhook.url);
      } finally {
        db.close();
      }

      // 10. Clicking Unpair in Scope notifies webhook and detaches cleanly.
      await chat.getByRole("button", { name: "Unpair T3 Code agent" }).click();
      await expect.poll(() => webhook.hits.length, { timeout: 10_000 }).toBe(4);
      expect(webhook.hits[3]!.body).toMatchObject({
        event: "unpaired",
        sessionId: paired.session.sessionId,
      });

      const statusAfter = JSON.parse(await cli(["chat", "status"])) as {
        sessions: unknown[];
      };
      expect(statusAfter.sessions).toEqual([]);
    } finally {
      await application.close();
      await webhook.close();
    }
  }, 120_000);

  test("pairs locally via T3CODE_THREAD_ID and delivers messages through the local T3 Code CLI shim", async () => {
    const fakeT3Home = await mkdtemp(join(tmpdir(), "scope-fake-t3-"));
    const binDir = join(fakeT3Home, "bin");
    const logFile = join(fakeT3Home, "invocations.jsonl");
    await mkdir(binDir, { recursive: true });
    const shimScript = join(binDir, "t3.mjs");
    await writeFile(
      shimScript,
      `import { appendFileSync, readFileSync } from "node:fs";
const stdin = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), stdin }) + "\\n");
process.stdout.write(JSON.stringify({ delivery: "sent", runId: "run-1" }) + "\\n");
`,
    );
    if (process.platform === "win32") {
      await writeFile(
        join(binDir, "t3.cmd"),
        `@echo off\r\n"${process.execPath}" "${shimScript}" %*\r\n`,
      );
    } else {
      const posixShim = join(binDir, "t3");
      await writeFile(posixShim, `#!/bin/sh\nexec "${process.execPath}" "${shimScript}" "$@"\n`);
      await chmod(posixShim, 0o755);
    }

    const threadId = "thread:delegated-task:command%3Amcp%3Atest-local-1%3Adelegate-task%3Ademo-1";
    const fixture = await desktopFixture({
      env: { T3CODE_HOME: fakeT3Home, T3CODE_THREAD_ID: threadId },
    });
    const application = await fixture.launch();
    const page = await application.firstWindow();
    const cli = async (args: string[]) => (await fixture.cli(...args)).stdout;

    try {
      await page.getByRole("main").waitFor();
      const created = JSON.parse(
        await cli(["canvas", "create", "--title", "Local T3 Pairing"]),
      ) as { tabId: string };
      const card = JSON.parse(
        await cli([
          "canvas",
          "add-card",
          created.tabId,
          "--type",
          "boxes",
          "--title",
          "Local Flow",
          "--open",
        ]),
      ) as { cardId: string };

      // Omit --webhook-url and --thread-id: CLI auto-detects T3CODE_THREAD_ID.
      const paired = JSON.parse(
        await cli(["chat", "pair", created.tabId, card.cardId, "--label", "Local subagent"]),
      ) as {
        type: string;
        session: { sessionId: string; transport?: string; threadId?: string };
      };
      expect(paired.type).toBe("paired");
      expect(paired.session.transport).toBe("t3-thread");
      expect(paired.session.threadId).toBe(threadId);

      await page.getByRole("tab", { name: "Local T3 Pairing" }).click();
      await expect
        .poll(() => application.windows().find((win) => win.url() === "scope://app/chat.html"), {
          timeout: 15_000,
        })
        .toBeTruthy();
      const chat = application.windows().find((win) => win.url() === "scope://app/chat.html")!;
      await chat.getByText("T3 Code · Local subagent").waitFor();

      const field = chat.getByLabel("Message", { exact: true });
      await expect.poll(() => field.isEnabled()).toBe(true);
      await field.fill("Make the chat box wider");
      await field.press("Enter");

      await expect
        .poll(
          async () => {
            if (!existsSync(logFile)) return 0;
            const text = await readFile(logFile, "utf8");
            return text.trim().split("\n").filter(Boolean).length;
          },
          { timeout: 10_000 },
        )
        .toBe(1);

      const recorded = JSON.parse((await readFile(logFile, "utf8")).trim()) as {
        argv: string[];
        stdin: string;
      };
      expect(recorded.argv).toEqual(["thread", "send", "--json", threadId, "-"]);
      expect(recorded.stdin).toContain("[Scope chat message]");
      expect(recorded.stdin).toContain("Make the chat box wider");
      expect(recorded.stdin).toContain(paired.session.sessionId);

      // Unpair cleanly sends unpaired event via local T3 CLI.
      await chat.getByRole("button", { name: "Unpair T3 Code agent" }).click();
      await expect
        .poll(
          async () => {
            const text = await readFile(logFile, "utf8");
            return text.trim().split("\n").filter(Boolean).length;
          },
          { timeout: 10_000 },
        )
        .toBe(2);
      const lines = (await readFile(logFile, "utf8")).trim().split("\n");
      const unpairCall = JSON.parse(lines[1]!) as { argv: string[]; stdin: string };
      expect(unpairCall.argv).toEqual(["thread", "send", "--json", threadId, "-"]);
      expect(unpairCall.stdin).toContain("[Scope chat unpaired]");
    } finally {
      await application.close();
      await rm(fakeT3Home, { recursive: true, force: true });
    }
  }, 120_000);

  test("pairs a T3 Code agent with a canvas board, follows into unpaired cards with openCard context, supports multi-scope Undo turn, survives restart, and respects Trashcan", async () => {
    const webhook = await startMockWebhookServer();
    const fixture = await desktopFixture();
    let application = await fixture.launch();
    let page = await application.firstWindow();
    const cli = async (args: string[]) => (await fixture.cli(...args)).stdout;

    try {
      await page.getByRole("main").waitFor();

      // 1. Create a canvas and open it on the board. No chat latch should show before pairing.
      const created = JSON.parse(
        await cli(["canvas", "create", "--title", "POE Build Planner"]),
      ) as { tabId: string };
      const tabId = created.tabId;
      await page.getByRole("tab", { name: "POE Build Planner" }).click();
      await page.getByRole("toolbar", { name: "Board" }).waitFor();
      expect(await page.getByRole("button", { name: /Show chat|Hide chat/i }).count()).toBe(0);

      // 2. Pair a T3 Code agent to `board`.
      const paired = JSON.parse(
        await cli([
          "chat",
          "pair",
          tabId,
          "board",
          "--label",
          "Canvas coordinator",
          "--webhook-url",
          webhook.url,
        ]),
      ) as { type: string; session: { sessionId: string; cardId: string } };
      expect(paired.type).toBe("paired");
      expect(paired.session.cardId).toBe("board");

      // Board now shows the chat latch and chat panel with whole-canvas header.
      await page.getByRole("button", { name: "Hide chat" }).waitFor();
      await expect
        .poll(() => application.windows().find((win) => win.url() === "scope://app/chat.html"), {
          timeout: 15_000,
        })
        .toBeTruthy();
      let chat = application.windows().find((win) => win.url() === "scope://app/chat.html")!;
      await chat.getByText("T3 Code · Canvas · Canvas coordinator").waitFor();
      await chat.getByText("Ask about this canvas or its cards.").waitFor();
      await chat.getByRole("button", { name: "Unpair from this canvas" }).waitFor();

      // 3. Send a message from the board -> webhook gets cardId "board" without openCard.
      let field = chat.getByLabel("Message", { exact: true });
      await expect.poll(() => field.isEnabled()).toBe(true);
      await field.fill("Add an architecture card with one box");
      await field.press("Enter");
      await expect.poll(() => webhook.hits.length, { timeout: 10_000 }).toBe(1);
      const firstHit = webhook.hits[0]!.body as {
        event: string;
        cardId: string;
        turnId: string;
        openCard?: unknown;
      };
      expect(firstHit.event).toBe("message");
      expect(firstHit.cardId).toBe("board");
      expect(firstHit.openCard).toBeUndefined();

      // 4. Agent adds a card, edits it, and arranges using the board turnId, then finishes the turn.
      const added = JSON.parse(
        await cli([
          "canvas",
          "add-card",
          tabId,
          "--type",
          "boxes",
          "--title",
          "Passive Tree",
          "--turn-id",
          firstHit.turnId,
        ]),
      ) as { cardId: string };
      const edited = JSON.parse(
        await cli([
          "canvas",
          "edit",
          tabId,
          added.cardId,
          JSON.stringify([{ action: "add", text: "Keystone Node", x: 40, y: 40, w: 180, h: 80 }]),
          "--turn-id",
          firstHit.turnId,
        ]),
      ) as { ok: boolean };
      expect(edited.ok).toBe(true);
      await cli(["canvas", "arrange", tabId, "--turn-id", firstHit.turnId]);
      await cli(["chat", "post", tabId, "board", "Added Passive Tree card with Keystone Node."]);
      await cli(["chat", "finish", tabId, "board", "--turn-id", firstHit.turnId]);

      // 5. Undo turn rolls back BOTH the card edit and the board card creation atomically.
      const undoBtn = chat.getByRole("button", { name: "Undo turn" });
      await undoBtn.waitFor();
      await undoBtn.click();
      await chat.getByText("Undone").waitFor();
      const afterUndoList = JSON.parse(await cli(["canvas", "list"])) as {
        canvases: { tabId: string; cards: unknown[] }[];
      };
      expect(afterUndoList.canvases.find((c) => c.tabId === tabId)?.cards).toEqual([]);

      // 6. Add a fresh card, type a draft in the chat box, then have the agent call `open-card`:
      //    the persistent board chat must stay mounted and keep the user's draft!
      const liveCard = JSON.parse(
        await cli(["canvas", "add-card", tabId, "--type", "boxes", "--title", "Skill Gems"]),
      ) as { cardId: string };
      await field.fill("Make the title bold");
      await cli(["canvas", "open-card", tabId, liveCard.cardId]);
      await page.getByRole("button", { name: "Board" }).waitFor();
      expect(await field.inputValue()).toBe("Make the title bold");

      // Send the draft while the card is open -> webhook includes validated `openCard` context!
      await field.press("Enter");
      await expect.poll(() => webhook.hits.length, { timeout: 10_000 }).toBe(2);
      const secondHit = webhook.hits[1]!.body as {
        cardId: string;
        turnId: string;
        openCard?: { cardId: string; type: string; title: string };
      };
      expect(secondHit.cardId).toBe("board");
      expect(secondHit.openCard).toEqual({
        cardId: liveCard.cardId,
        type: "boxes",
        title: "Skill Gems",
      });
      await cli(["chat", "post", tabId, "board", "Got it, updating Skill Gems."]);
      await cli(["chat", "finish", tabId, "board", "--turn-id", secondHit.turnId]);

      // 7. Close the unpaired card back to the board (with local chat OFF, then ON):
      //    the board chat panel must stay open and never vanish!
      await page.getByRole("button", { name: "Board" }).click();
      await page.getByRole("toolbar", { name: "Board" }).waitFor();
      await chat.getByText("Got it, updating Skill Gems.").waitFor();
      await page.getByRole("button", { name: "Hide chat" }).waitFor();

      await page.evaluate(() => window.scope.saveSettings({ cardChatEnabled: true }));
      await cli(["canvas", "open-card", tabId, liveCard.cardId]);
      await page.getByRole("button", { name: "Board" }).waitFor();
      await page.getByRole("button", { name: "Board" }).click();
      await page.getByRole("toolbar", { name: "Board" }).waitFor();
      await chat.getByText("T3 Code · Canvas · Canvas coordinator").waitFor();

      // 8. Pair a card-specific agent on Skill Gems -> card shows card agent; unpairing it reveals board agent.
      const cardPair = JSON.parse(
        await cli([
          "chat",
          "pair",
          tabId,
          liveCard.cardId,
          "--label",
          "Card specialist",
          "--webhook-url",
          webhook.url,
        ]),
      ) as { session: { sessionId: string } };
      await cli(["canvas", "open-card", tabId, liveCard.cardId]);
      await chat.getByText("T3 Code · Card specialist").waitFor();
      await chat.getByRole("button", { name: "Unpair T3 Code agent" }).click();
      await expect.poll(() => webhook.hits.length, { timeout: 10_000 }).toBe(3);
      expect(webhook.hits[2]!.body).toMatchObject({
        event: "unpaired",
        sessionId: cardPair.session.sessionId,
        cardId: liveCard.cardId,
      });
      await chat.getByText("T3 Code · Canvas · Canvas coordinator").waitFor();

      // 9. Verify schema v29 persistence in `canvas_board_chat` (no secrets, no synthetic card row).
      const dbPath = join(fixture.directory, "desktop", "artifacts", "scope.db");
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(29);
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        const boardRows = db
          .prepare("SELECT tab_id, items FROM canvas_board_chat WHERE tab_id = ?")
          .all(tabId) as { tab_id: string; items: string }[];
        expect(boardRows).toHaveLength(1);
        expect(boardRows[0]!.items).toContain("Got it, updating Skill Gems.");
        expect(boardRows[0]!.items).not.toContain(webhook.url);
        const fakeCard = db
          .prepare("SELECT card_id FROM canvas_cards WHERE tab_id = ? AND card_id = 'board'")
          .get(tabId);
        expect(fakeCard).toBeUndefined();
      } finally {
        db.close();
      }

      // 10. Restart Scope -> board chat is hidden until paired again, then saved history returns!
      await application.close();
      application = await fixture.launch();
      page = await application.firstWindow();
      await page.getByRole("main").waitFor();
      await page.getByRole("tab", { name: "POE Build Planner" }).click();
      await cli(["canvas", "open-card", tabId, "board"]);
      await page.getByRole("toolbar", { name: "Board" }).waitFor();
      expect(await page.getByRole("button", { name: /Show chat|Hide chat/i }).count()).toBe(0);

      await cli([
        "chat",
        "pair",
        tabId,
        "board",
        "--label",
        "Canvas coordinator",
        "--webhook-url",
        webhook.url,
      ]);
      await expect
        .poll(() => application.windows().find((win) => win.url() === "scope://app/chat.html"), {
          timeout: 15_000,
        })
        .toBeTruthy();
      chat = application.windows().find((win) => win.url() === "scope://app/chat.html")!;
      await chat.getByText("Got it, updating Skill Gems.").waitFor();
      field = chat.getByLabel("Message", { exact: true });
      expect(await field.isEnabled()).toBe(true);

      // 11. Trashing the canvas rejects board pairing; restoring preserves saved chat and allows pairing again.
      await page.evaluate((id) => window.scope.closeTab(id), tabId);
      await expect(
        fixture.cli(
          "chat",
          "pair",
          tabId,
          "board",
          "--label",
          "Should fail",
          "--webhook-url",
          webhook.url,
        ),
      ).rejects.toThrow();

      await page.evaluate((id) => window.scope.restoreTab(id), tabId);
      await page.reload();
      await page.getByRole("main").waitFor();
      const restoredPair = JSON.parse(
        await cli([
          "chat",
          "pair",
          tabId,
          "board",
          "--label",
          "Canvas coordinator",
          "--webhook-url",
          webhook.url,
        ]),
      ) as { type: string };
      expect(restoredPair.type).toBe("paired");
      await page.getByRole("tab", { name: "POE Build Planner" }).click();
      await expect
        .poll(() => application.windows().find((win) => win.url() === "scope://app/chat.html"), {
          timeout: 15_000,
        })
        .toBeTruthy();
      chat = application.windows().find((win) => win.url() === "scope://app/chat.html")!;
      await chat.getByText("Got it, updating Skill Gems.").waitFor();
    } finally {
      await application.close();
      await webhook.close();
    }
  }, 150_000);
});
