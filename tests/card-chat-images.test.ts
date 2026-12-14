import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { DesktopStore } from "../apps/desktop/src/desktop-store.ts";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { DesktopLifecycle } from "../apps/desktop/src/lifecycle.ts";
import { APP_CARD_ID } from "../apps/desktop/src/canvas-records/contract.ts";
import {
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  type ChatImageUpload,
} from "../apps/desktop/src/card-chat/contract.ts";
import { decodeChatSend, validateChatImages } from "../apps/desktop/src/card-chat/images.ts";
import { buildClaudeUserMessage } from "../apps/desktop/src/card-chat/claude.ts";
import { buildCodexTurnInput } from "../apps/desktop/src/card-chat/codex.ts";
import type { ChatHarness, HarnessImage } from "../apps/desktop/src/card-chat/harness.ts";
import { scriptedHarness, type ScriptedChat } from "../apps/desktop/src/card-chat/scripted.ts";
import { CardChats } from "../apps/desktop/src/card-chat/service.ts";
import { CANVAS_TAB_TYPE, canvasTabState } from "../apps/desktop/src/plugins/canvas/contract.ts";

// Minimal valid 1x1 synthetic images for all four supported formats.
const PNG_1X1 = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const JPEG_1X1 = new Uint8Array(
  Buffer.from(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
    "base64",
  ),
);
const WEBP_1X1 = new Uint8Array(
  Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64"),
);
const GIF_1X1 = new Uint8Array(
  Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
);

/** Builds a valid PNG whose total byte length equals `targetBytes` via trailing padding in an ancillary chunk. */
function makeSizedPng(targetBytes: number): Uint8Array {
  const out = new Uint8Array(targetBytes);
  out.set(PNG_1X1, 0);
  return out;
}

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function openTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "scope-chat-images-"));
  dirs.push(dir);
  const desktop = new DesktopStore(dir);
  await desktop.load();
  const artifactsDir = join(dir, "artifacts");
  const store = await ArtifactStore.open(artifactsDir);
  const lifecycle = new DesktopLifecycle(store, desktop);
  await lifecycle.recover();
  const workspace = await lifecycle.workspace();
  const groupId = workspace.groups[0]!.id;

  const createCanvasCard = async (title = "Proto card") => {
    const tabId = randomUUID();
    await lifecycle.openTab({
      id: tabId,
      groupId,
      type: CANVAS_TAB_TYPE,
      title: "Canvas",
      state: canvasTabState(),
    });
    const created = await store.canvases.change(
      {
        tabId,
        requestId: randomUUID().replaceAll("-", ""),
        target: { board: true },
        base: 0,
        label: "Add prototype",
        ops: [
          {
            op: "put",
            id: "$card",
            value: { type: "prototype", title, x: 0, y: 0, w: 400, h: 300, z: "V" },
          },
        ],
      },
      "person",
    );
    if (!created.ok) throw new Error(created.message);
    return { tabId, cardId: created.refs.$card! };
  };

  return { dir, artifactsDir, store, desktop, lifecycle, groupId, createCanvasCard };
}

describe("card chat image SQLite v28 storage, migration, pruning, cascade, and promotion", () => {
  test("migrates schema v27 database to v28 idempotently while preserving existing rows", async () => {
    const { artifactsDir, store, desktop, createCanvasCard } = await openTempWorkspace();
    const { tabId, cardId } = await createCanvasCard("Legacy card");
    await store.chats.save(tabId, cardId, {
      harness: "claude",
      session: "sess-legacy",
      running: false,
      items: [{ kind: "message", id: "person-1", role: "person", text: "Existing message" }],
      turn: null,
    });
    await store.close();
    await desktop.close();

    // Simulate a schema v27 database before canvas_chat_images existed.
    const dbPath = join(artifactsDir, "scope.db");
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("DROP TABLE canvas_chat_images");
      raw.exec("PRAGMA user_version = 27");
      expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(27);
    } finally {
      raw.close();
    }

    const reopened = await ArtifactStore.open(artifactsDir);
    try {
      const chat = await reopened.chats.read(tabId, cardId);
      expect(chat?.items).toEqual([
        { kind: "message", id: "person-1", role: "person", text: "Existing message" },
      ]);

      // Verify schema v28 table and index exist and foreign keys are intact.
      const verify = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(verify.prepare("PRAGMA user_version").get()?.user_version).toBe(28);
        const table = verify
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name='canvas_chat_images'",
          )
          .get();
        expect(table).toEqual({ name: "canvas_chat_images" });
        const index = verify
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type='index' AND name='canvas_chat_images_card_idx'",
          )
          .get();
        expect(index).toEqual({ name: "canvas_chat_images_card_idx" });
        expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        verify.close();
      }
    } finally {
      await reopened.close();
    }

    // Reopening a second time is idempotent.
    const third = await ArtifactStore.open(artifactsDir);
    await third.close();
  });

  test("stores all four image formats, enforces target scoping on read, prunes orphans on save, and cascades on delete", async () => {
    const { artifactsDir, store, desktop, createCanvasCard } = await openTempWorkspace();
    try {
      const cardA = await createCanvasCard("Card A");
      const cardB = await createCanvasCard("Card B");

      const uploads: ChatImageUpload[] = [
        { mediaType: "image/png", bytes: PNG_1X1, name: "a.png" },
        { mediaType: "image/jpeg", bytes: JPEG_1X1, name: "b.jpg" },
        { mediaType: "image/webp", bytes: WEBP_1X1, name: "c.webp" },
        { mediaType: "image/gif", bytes: GIF_1X1, name: "d.gif" },
      ];
      const savedA = await store.chats.saveImages(cardA.tabId, cardA.cardId, uploads);
      expect(savedA).toHaveLength(4);
      expect(
        savedA.map((img) => ({ mediaType: img.mediaType, width: img.width, height: img.height })),
      ).toEqual([
        { mediaType: "image/png", width: 1, height: 1 },
        { mediaType: "image/jpeg", width: 1, height: 1 },
        { mediaType: "image/webp", width: 1, height: 1 },
        { mediaType: "image/gif", width: 1, height: 1 },
      ]);

      const savedB = await store.chats.saveImages(cardB.tabId, cardB.cardId, [
        { mediaType: "image/png", bytes: PNG_1X1, name: "other.png" },
      ]);

      // Target scoping: card A reads its own images, never card B's.
      const readA0 = await store.chats.readImage(cardA.tabId, cardA.cardId, savedA[0]!.id);
      expect(readA0?.mediaType).toBe("image/png");
      expect(Buffer.from(readA0!.bytes).equals(PNG_1X1)).toBe(true);
      expect(await store.chats.readImage(cardA.tabId, cardA.cardId, savedB[0]!.id)).toBeNull();
      expect(await store.chats.readImage(cardB.tabId, cardB.cardId, savedA[0]!.id)).toBeNull();

      // Save chat referencing only images 0 and 2 -> images 1 and 3 are pruned; card B stays intact.
      await store.chats.save(cardA.tabId, cardA.cardId, {
        harness: "claude",
        session: null,
        running: false,
        items: [
          {
            kind: "message",
            id: "person-1",
            role: "person",
            text: "Keep two",
            images: [
              { id: savedA[0]!.id, mediaType: "image/png", width: 1, height: 1, name: "a.png" },
              { id: savedA[2]!.id, mediaType: "image/webp", width: 1, height: 1, name: "c.webp" },
            ],
          },
        ],
        turn: null,
      });
      expect(await store.chats.readImage(cardA.tabId, cardA.cardId, savedA[0]!.id)).not.toBeNull();
      expect(await store.chats.readImage(cardA.tabId, cardA.cardId, savedA[1]!.id)).toBeNull();
      expect(await store.chats.readImage(cardA.tabId, cardA.cardId, savedA[2]!.id)).not.toBeNull();
      expect(await store.chats.readImage(cardA.tabId, cardA.cardId, savedA[3]!.id)).toBeNull();
      expect(await store.chats.readImage(cardB.tabId, cardB.cardId, savedB[0]!.id)).not.toBeNull();

      // Deleting tab A cascades removal of all canvas_chat_images rows for tab A.
      const trashedAt = Date.now();
      await store.trashTab(cardA.tabId, trashedAt);
      await store.emptyTrash([{ id: cardA.tabId, trashedAt }]);

      const db = new DatabaseSync(join(artifactsDir, "scope.db"), { readOnly: true });
      try {
        const remainingA = db
          .prepare("SELECT count(*) AS n FROM canvas_chat_images WHERE tab_id = ?")
          .get(cardA.tabId);
        expect(remainingA?.n).toBe(0);
        const remainingB = db
          .prepare("SELECT count(*) AS n FROM canvas_chat_images WHERE tab_id = ?")
          .get(cardB.tabId);
        expect(remainingB?.n).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      await store.close();
      await desktop.close();
    }
  });

  test("promotePrototypeToApp copies referenced chat images with fresh UUIDs and remaps item refs", async () => {
    const { store, desktop, createCanvasCard } = await openTempWorkspace();
    try {
      const source = await createCanvasCard("Promotable Proto");
      const [img1, img2] = await store.chats.saveImages(source.tabId, source.cardId, [
        { mediaType: "image/png", bytes: PNG_1X1, name: "header.png" },
        { mediaType: "image/webp", bytes: WEBP_1X1, name: "footer.webp" },
      ]);
      await store.chats.save(source.tabId, source.cardId, {
        harness: "codex",
        session: "thread-123",
        running: false,
        items: [
          {
            kind: "message",
            id: "person-1",
            role: "person",
            text: "Fix this spacing",
            images: [
              { id: img1!.id, mediaType: "image/png", width: 1, height: 1, name: "header.png" },
            ],
          },
          {
            kind: "message",
            id: "person-2",
            role: "person",
            text: "",
            images: [
              { id: img2!.id, mediaType: "image/webp", width: 1, height: 1, name: "footer.webp" },
            ],
          },
        ],
        turn: null,
      });

      const appTab = await store.promotePrototypeToApp({
        sourceTabId: source.tabId,
        sourceCardId: source.cardId,
      });
      const promotedChat = await store.chats.read(appTab.id, APP_CARD_ID);
      expect(promotedChat).not.toBeNull();
      const firstMsg = promotedChat!.items[0];
      const secondMsg = promotedChat!.items[1];
      expect(firstMsg?.kind).toBe("message");
      expect(secondMsg?.kind).toBe("message");
      if (firstMsg?.kind !== "message" || secondMsg?.kind !== "message")
        throw new Error("Expected messages");

      const newId1 = firstMsg.images?.[0]?.id;
      const newId2 = secondMsg.images?.[0]?.id;
      expect(newId1).toBeTruthy();
      expect(newId2).toBeTruthy();
      expect(newId1).not.toBe(img1!.id);
      expect(newId2).not.toBe(img2!.id);

      // Promoted app owns its own copies with identical bytes and cannot read source IDs.
      const copied1 = await store.chats.readImage(appTab.id, APP_CARD_ID, newId1!);
      const copied2 = await store.chats.readImage(appTab.id, APP_CARD_ID, newId2!);
      expect(copied1?.mediaType).toBe("image/png");
      expect(Buffer.from(copied1!.bytes).equals(PNG_1X1)).toBe(true);
      expect(copied2?.mediaType).toBe("image/webp");
      expect(Buffer.from(copied2!.bytes).equals(WEBP_1X1)).toBe(true);
      expect(await store.chats.readImage(appTab.id, APP_CARD_ID, img1!.id)).toBeNull();

      // Deleting the source canvas tab leaves the promoted app's copied images intact.
      const trashedAt = Date.now();
      await store.trashTab(source.tabId, trashedAt);
      await store.emptyTrash([{ id: source.tabId, trashedAt }]);
      expect(await store.chats.readImage(appTab.id, APP_CARD_ID, newId1!)).not.toBeNull();
      expect(await store.chats.readImage(appTab.id, APP_CARD_ID, newId2!)).not.toBeNull();
    } finally {
      await store.close();
      await desktop.close();
    }
  });

  test("CardChats marks chat running before awaiting saveImages and restores state if saveImages fails", async () => {
    const { dir, store, desktop, createCanvasCard } = await openTempWorkspace();
    const card = await createCanvasCard("Race Card");
    const harness = scriptedHarness();
    const script = (globalThis as { scopeScriptedChat?: ScriptedChat }).scopeScriptedChat!;
    script.turns["Second"] = [{ say: "Ok" }];

    let releaseSave!: () => void;
    let failFirstSave = true;
    const chats = new CardChats(
      [harness],
      () => {},
      {
        read: ({ tabId, cardId }) => store.chats.read(tabId, cardId),
        save: ({ tabId, cardId }, chat) => store.chats.save(tabId, cardId, chat),
        saveImages: async ({ tabId, cardId }, imgs) => {
          if (failFirstSave) {
            await new Promise<void>((resolve) => {
              releaseSave = resolve;
            });
            failFirstSave = false;
            throw new Error("Disk busy");
          }
          return store.chats.saveImages(tabId, cardId, imgs);
        },
        readImage: ({ tabId, cardId }, id) => store.chats.readImage(tabId, cardId, id),
        folderMade: (key) => store.chats.folderMade(key),
        goneFolders: () => store.chats.goneFolders(),
        forgetFolder: (key) => store.chats.forgetFolder(key),
      },
      dir,
      () => null,
    );

    try {
      await chats.load(card);
      const firstSend = chats.send(card, {
        text: "First",
        images: [{ mediaType: "image/png", bytes: PNG_1X1, name: "one.png" }],
      });
      // While saveImages is pending, a second send must be rejected as busy.
      await expect(chats.send(card, { text: "Concurrent" })).rejects.toThrow(
        /Wait for the current turn/i,
      );
      releaseSave();
      await expect(firstSend).rejects.toThrow(/Disk busy/);

      // After saveImages fails, chat.running is restored so the next send succeeds.
      await chats.send(card, {
        text: "Second",
        images: [{ mediaType: "image/png", bytes: PNG_1X1, name: "two.png" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(script.messages).toHaveLength(1);
      expect(script.messages[0]!.text).toBe("Second");
    } finally {
      chats.close();
      await store.close();
      await desktop.close();
    }
  });
});

describe("main-process chat image validation", () => {
  test("rejects empty messages without images and accepts image-only messages", () => {
    expect(() => decodeChatSend({ text: "   " })).toThrow(/message or attach an image/i);
    expect(() => decodeChatSend({ text: "", images: [] })).toThrow(/message or attach an image/i);

    const imageOnly = decodeChatSend({
      text: "",
      images: [{ mediaType: "image/png", bytes: PNG_1X1, name: "shot.png" }],
    });
    expect(imageOnly.text).toBe("");
    expect(imageOnly.images).toHaveLength(1);
  });

  test("enforces count, per-image size, total size, and magic-byte validation", () => {
    const validUpload: ChatImageUpload = { mediaType: "image/png", bytes: PNG_1X1 };

    // > 4 images rejected
    expect(() =>
      validateChatImages(
        Array.from({ length: MAX_CHAT_IMAGES_PER_MESSAGE + 1 }, () => validUpload),
      ),
    ).toThrow(/at most 4 images/i);

    // > 5 MiB single image rejected
    const oversized = makeSizedPng(MAX_CHAT_IMAGE_BYTES + 1);
    expect(() => validateChatImages([{ mediaType: "image/png", bytes: oversized }])).toThrow(
      /5 MiB/i,
    );

    // > 12 MiB total rejected (3 x 4.5 MiB = 13.5 MiB)
    const fourPointFiveMiB = makeSizedPng(4.5 * 1024 * 1024);
    expect(() =>
      validateChatImages([
        { mediaType: "image/png", bytes: fourPointFiveMiB },
        { mediaType: "image/png", bytes: fourPointFiveMiB },
        { mediaType: "image/png", bytes: fourPointFiveMiB },
      ]),
    ).toThrow(/12 MiB/i);

    // Spoofed MIME type (PNG bytes claimed as JPEG) rejected
    expect(() => validateChatImages([{ mediaType: "image/jpeg", bytes: PNG_1X1 }])).toThrow(
      /media type/i,
    );

    // Random garbage bytes claiming PNG rejected
    expect(() =>
      validateChatImages([
        { mediaType: "image/png", bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
      ]),
    ).toThrow(/media type/i);

    // Empty bytes rejected
    expect(() => validateChatImages([{ mediaType: "image/png", bytes: new Uint8Array() }])).toThrow(
      /empty/i,
    );
  });
});

describe("harness delivery and CardChats image persistence", () => {
  const sampleImage: HarnessImage = {
    id: "00000000-0000-4000-8000-000000000001",
    mediaType: "image/png",
    bytes: PNG_1X1,
    name: "markup.png",
  };

  test("buildClaudeUserMessage emits base64 image content blocks with optional text block", () => {
    const textOnly = buildClaudeUserMessage("Hello");
    expect(textOnly.message.content).toBe("Hello");

    const withText = buildClaudeUserMessage("Fix button", [sampleImage]);
    expect(withText.message.content).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from(PNG_1X1).toString("base64"),
        },
      },
      { type: "text", text: "Fix button" },
    ]);

    const imageOnly = buildClaudeUserMessage("", [sampleImage]);
    expect(imageOnly.message.content).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from(PNG_1X1).toString("base64"),
        },
      },
    ]);
    const whitespaceText = buildClaudeUserMessage("   ", [sampleImage]);
    expect(whitespaceText.message.content).toEqual([
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from(PNG_1X1).toString("base64"),
        },
      },
    ]);
  });

  test("buildCodexTurnInput emits inline data-URL image inputs for text+image and image-only turns", () => {
    expect(buildCodexTurnInput("Hello")).toEqual([
      { type: "text", text: "Hello", text_elements: [] },
    ]);

    const expectedUrl = `data:image/png;base64,${Buffer.from(PNG_1X1).toString("base64")}`;
    expect(buildCodexTurnInput("Fix header", [sampleImage])).toEqual([
      { type: "text", text: "Fix header", text_elements: [] },
      { type: "image", url: expectedUrl },
    ]);

    expect(buildCodexTurnInput("", [sampleImage])).toEqual([{ type: "image", url: expectedUrl }]);
  });

  test("CardChats sends image-only and text+image messages, persists lightweight refs, and reloads across restart", async () => {
    const { dir, artifactsDir, store, desktop, createCanvasCard } = await openTempWorkspace();
    const cardA = await createCanvasCard("App Card");
    const cardB = await createCanvasCard("Other Card");

    const harness = scriptedHarness();
    const script = (globalThis as { scopeScriptedChat?: ScriptedChat }).scopeScriptedChat!;
    script.turns[""] = [{ say: "Got your screenshot." }];
    script.turns["Adjust padding"] = [{ say: "Updated padding." }];

    const makeChats = (targetStore: ArtifactStore, harnesses: ChatHarness[]) =>
      new CardChats(
        harnesses,
        () => {},
        {
          read: ({ tabId, cardId }) => targetStore.chats.read(tabId, cardId),
          save: ({ tabId, cardId }, chat) => targetStore.chats.save(tabId, cardId, chat),
          saveImages: ({ tabId, cardId }, imgs) =>
            targetStore.chats.saveImages(tabId, cardId, imgs),
          readImage: ({ tabId, cardId }, id) => targetStore.chats.readImage(tabId, cardId, id),
          folderMade: (key) => targetStore.chats.folderMade(key),
          goneFolders: () => targetStore.chats.goneFolders(),
          forgetFolder: (key) => targetStore.chats.forgetFolder(key),
        },
        dir,
        () => null,
      );

    const chats = makeChats(store, [harness]);
    try {
      await chats.load(cardA);

      // 1. Send image-only message
      await chats.send(cardA, {
        text: "",
        images: [{ mediaType: "image/png", bytes: PNG_1X1, name: "only.png" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      // 2. Send text + image message
      await chats.send(cardA, {
        text: "Adjust padding",
        images: [{ mediaType: "image/webp", bytes: WEBP_1X1, name: "pad.webp" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(script.messages).toHaveLength(2);
      expect(script.messages[0]!.text).toBe("");
      expect(script.messages[0]!.images).toHaveLength(1);
      expect(Buffer.from(script.messages[0]!.images[0]!.bytes).equals(PNG_1X1)).toBe(true);
      expect(script.messages[1]!.text).toBe("Adjust padding");
      expect(script.messages[1]!.images).toHaveLength(1);
      expect(Buffer.from(script.messages[1]!.images[0]!.bytes).equals(WEBP_1X1)).toBe(true);

      // Verify canvas_chat.items holds lightweight refs, never raw base64 blobs.
      const db = new DatabaseSync(join(artifactsDir, "scope.db"), { readOnly: true });
      try {
        const row = db
          .prepare("SELECT items FROM canvas_chat WHERE tab_id = ? AND card_id = ?")
          .get(cardA.tabId, cardA.cardId) as { items: string };
        expect(row.items).not.toContain(Buffer.from(PNG_1X1).toString("base64"));
      } finally {
        db.close();
      }

      chats.close();

      // Simulate restart with a brand-new CardChats instance reading from SQLite.
      const reloaded = makeChats(store, [harness]);
      try {
        await reloaded.load(cardA);
        const state = reloaded.state(cardA);
        const personMessages = state.items.filter(
          (item) => item.kind === "message" && item.role === "person",
        );
        expect(personMessages).toHaveLength(2);
        const firstImgId =
          personMessages[0]?.kind === "message" ? personMessages[0].images?.[0]?.id : undefined;
        const secondImgId =
          personMessages[1]?.kind === "message" ? personMessages[1].images?.[0]?.id : undefined;
        expect(firstImgId).toBeTruthy();
        expect(secondImgId).toBeTruthy();

        const loaded1 = await reloaded.readImage(cardA, firstImgId!);
        expect(loaded1?.mediaType).toBe("image/png");
        expect(Buffer.from(loaded1!.bytes).equals(PNG_1X1)).toBe(true);

        // Another target cannot read cardA's image.
        expect(await reloaded.readImage(cardB, firstImgId!)).toBeNull();
      } finally {
        reloaded.close();
      }
    } finally {
      await store.close();
      await desktop.close();
    }
  });

  test("CardChats marks chat running before awaiting saveImages and restores state if saveImages fails", async () => {
    const { dir, store, desktop, createCanvasCard } = await openTempWorkspace();
    const card = await createCanvasCard("Race Card");
    const harness = scriptedHarness();
    const script = (globalThis as { scopeScriptedChat?: ScriptedChat }).scopeScriptedChat!;
    script.turns["Second"] = [{ say: "Ok" }];

    let releaseSave!: () => void;
    let failFirstSave = true;
    const chats = new CardChats(
      [harness],
      () => {},
      {
        read: ({ tabId, cardId }) => store.chats.read(tabId, cardId),
        save: ({ tabId, cardId }, chat) => store.chats.save(tabId, cardId, chat),
        saveImages: async ({ tabId, cardId }, imgs) => {
          if (failFirstSave) {
            await new Promise<void>((resolve) => {
              releaseSave = resolve;
            });
            failFirstSave = false;
            throw new Error("Disk busy");
          }
          return store.chats.saveImages(tabId, cardId, imgs);
        },
        readImage: ({ tabId, cardId }, id) => store.chats.readImage(tabId, cardId, id),
        folderMade: (key) => store.chats.folderMade(key),
        goneFolders: () => store.chats.goneFolders(),
        forgetFolder: (key) => store.chats.forgetFolder(key),
      },
      dir,
      () => null,
    );

    try {
      await chats.load(card);
      const firstSend = chats.send(card, {
        text: "First",
        images: [{ mediaType: "image/png", bytes: PNG_1X1, name: "one.png" }],
      });
      // While saveImages is pending, a second send must be rejected as busy.
      await expect(chats.send(card, { text: "Concurrent" })).rejects.toThrow(
        /Wait for the current turn/i,
      );
      releaseSave();
      await expect(firstSend).rejects.toThrow(/Disk busy/);

      // After saveImages fails, chat.running is restored so the next send succeeds.
      await chats.send(card, {
        text: "Second",
        images: [{ mediaType: "image/png", bytes: PNG_1X1, name: "two.png" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(script.messages).toHaveLength(1);
      expect(script.messages[0]!.text).toBe("Second");
    } finally {
      chats.close();
      await store.close();
      await desktop.close();
    }
  });
});
