import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "vite-plus/test";
import { CardChats, type PairedChatOptions } from "../apps/desktop/src/card-chat/service.ts";
import { deliverChatWebhook } from "../apps/desktop/src/card-chat/webhook.ts";
import type { SavedChat } from "../apps/desktop/src/library/card-chat-store.ts";

const target = { tabId: "11111111-1111-4111-8111-111111111111", cardId: "card1234" };
const agent = { target, label: "Subagent", webhookUrl: "https://hooks.example.test/t3" };

function openChats(options: PairedChatOptions = {}, row: SavedChat | null = null) {
  const saved = { row };
  const sent: string[] = [];
  const chats = new CardChats(
    [],
    () => {},
    {
      read: async () => structuredClone(saved.row),
      save: async (_target, chat) => {
        saved.row = structuredClone(chat);
      },
      saveImages: async () => [],
      readImage: async () => null,
      folderMade: async () => {},
      goneFolders: async () => [],
      forgetFolder: async () => {},
    },
    "paired-chat-turns",
    () => null,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      deliverWebhook: async (_config, payload) => {
        if (payload.event === "message") sent.push(payload.turnId);
      },
      ...options,
    },
  );
  const turns = () =>
    chats.state(target).items.flatMap((item) => (item.kind === "turn" ? [item] : []));
  return { chats, saved, sent, turns };
}

describe("paired chat turns", () => {
  test("an edit from outside leaves an unpaired card's saved chat alone", async () => {
    const row: SavedChat = {
      harness: "claude",
      session: "session-1",
      running: false,
      items: [{ kind: "message", id: "person-1", role: "person", text: "Earlier message" }],
      turn: null,
    };
    const { chats, saved } = openChats({}, row);
    expect(chats.ensureExternalTurn(target)).toBeUndefined();
    expect(chats.ensureExternalTurn(target, "turn-from-cli")).toBeUndefined();
    chats.recordExternalChanges(target, ["Added box"], "turn-from-cli");
    // Closing writes whatever is still waiting to be saved.
    chats.close();
    expect(saved.row).toEqual(row);
  });

  test("a late finish cannot end a newer turn", async () => {
    const { chats, sent, turns } = openChats();
    await chats.pair(agent);
    await chats.send(target, { text: "First" });
    await chats.stop(target);
    await chats.send(target, { text: "Second" });

    await expect(chats.finishPaired({ target, turnId: sent[0] })).rejects.toThrow(/already ended/);
    await expect(chats.finishPaired({ target })).rejects.toThrow(/turnId/);
    expect(chats.state(target).running).toBe(true);

    await chats.finishPaired({ target, turnId: sent[1] });
    expect(chats.state(target).running).toBe(false);
    expect(turns().map(({ id, state }) => [id, state])).toEqual([
      [sent[0], "stopped"],
      [sent[1], "done"],
    ]);
    chats.close();
  });

  test("an agent can finish its own first edits without a turn ID", async () => {
    const { chats, turns } = openChats();
    await chats.pair(agent);
    const turnId = chats.ensureExternalTurn(target)!;
    chats.recordExternalChanges(target, ["Added box"], turnId);
    await chats.finishPaired({ target });
    expect(turns()).toMatchObject([{ id: turnId, state: "done", changes: ["Added box"] }]);
    chats.close();
  });

  test("a failed delivery only fails its own turn", async () => {
    const failures: ((error: Error) => void)[] = [];
    const { chats, turns } = openChats({
      deliverWebhook: (_config, payload) =>
        payload.event === "message"
          ? new Promise((_resolve, reject) => failures.push(reject))
          : Promise.resolve(),
    });
    await chats.pair(agent);
    const first = chats.send(target, { text: "First" });
    await expect.poll(() => failures.length).toBe(1);
    await chats.stop(target);
    const second = chats.send(target, { text: "Second" });
    await expect.poll(() => failures.length).toBe(2);

    failures[0]!(new Error("Timed out"));
    await first;
    expect(chats.state(target).running).toBe(true);
    expect(turns().map(({ state }) => state)).toEqual(["stopped"]);

    failures[1]!(new Error("Refused"));
    await second;
    expect(chats.state(target).running).toBe(false);
    expect(turns().at(-1)).toMatchObject({ state: "failed", error: "Refused" });
    chats.close();
  });

  test("pairing again ends the turn the earlier agent left open", async () => {
    const { chats, sent, turns } = openChats();
    await chats.pair(agent);
    await chats.send(target, { text: "First" });
    await chats.pair({ ...agent, label: "Replacement" });
    expect(turns()).toMatchObject([{ id: sent[0], state: "stopped" }]);
    await chats.send(target, { text: "Second" });
    expect(sent).toHaveLength(2);
    chats.close();
  });
});

test("webhook delivery does not follow redirects", async () => {
  const listen = async (handler: RequestListener) => {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
  };
  let reached = 0;
  const other = await listen((_request, response) => {
    reached += 1;
    response.end();
  });
  const hook = await listen((_request, response) => {
    response.writeHead(307, { Location: other.url }).end();
  });
  try {
    await expect(
      deliverChatWebhook(
        { url: hook.url, secret: "secret" },
        { event: "stop", sessionId: "s", ...target, sentAt: "2026-12-29T13:00:00Z" },
      ),
    ).rejects.toThrow(/HTTP 307/);
    expect(reached).toBe(0);
  } finally {
    hook.server.close();
    other.server.close();
  }
});
