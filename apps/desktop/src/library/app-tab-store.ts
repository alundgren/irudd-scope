import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import { decode } from "@irudd-scope/protocol";
import {
  APP_CARD_ID,
  APP_TAB_TYPE,
  type BoardCard,
  type CardContent,
} from "../canvas-records/contract.ts";
import type { ChatImageMediaType, ChatImageRef, ChatItem } from "../card-chat/contract.ts";
import { PROTOTYPE_CARD_TYPE } from "../prototype/contract.ts";
import { Tab } from "../workspace/contract.ts";
import { appTabState, findCardType } from "../plugins/registry.ts";
import { initAppDataStateInTx } from "./app-migration-store.ts";
import { newIds } from "./canvas-store.ts";

type Sql = SqliteClient.SqliteClient;

type CopiedChatImageRow = {
  id: string;
  media_type: ChatImageMediaType;
  bytes: Uint8Array;
  width: number | null;
  height: number | null;
  name: string | null;
  created_at: number;
};

function insertAppTab(
  sql: Sql,
  {
    groupId,
    title,
    typeVersion,
    content,
    mode,
    chat,
  }: {
    groupId: string;
    title: string;
    typeVersion: number;
    content: CardContent;
    mode: "edit" | "use";
    chat?: {
      harness: string | null;
      items: string;
      images: readonly CopiedChatImageRow[];
    } | null;
  },
) {
  return Effect.gen(function* () {
    const now = Date.now();
    const tabId = randomUUID();
    yield* sql`INSERT INTO live_tabs(id, artifact_id, opened, document, position, permanent, last_visible_at, trashed_at, created_at)
      VALUES (${tabId}, NULL, 1, NULL, (SELECT coalesce(max(position), -1) + 1 FROM live_tabs WHERE opened = 1), 1, ${now}, NULL, ${now})`;

    // Re-key copied prototype records with fresh IDs owned by the new app tab so later undo/redo
    // of deletes can re-put those IDs without colliding with the source canvas card.
    const entries = Object.entries(content);
    const copiedContent: CardContent = {};
    if (entries.length) {
      const recordIds = yield* newIds(sql, tabId, entries.length);
      yield* sql`UPDATE canvas_ids SET scope = ${APP_CARD_ID} WHERE tab_id = ${tabId} AND ${sql.in("id", recordIds)}`;
      for (let i = 0; i < entries.length; i++) {
        copiedContent[recordIds[i]!] = entries[i]![1];
      }
    }

    const tab: Tab = {
      id: tabId,
      groupId,
      type: APP_TAB_TYPE,
      title,
      state: appTabState(mode),
    };
    const serializedContent = JSON.stringify(copiedContent);
    yield* sql`UPDATE live_tabs SET document = ${JSON.stringify(tab)} WHERE id = ${tabId}`;
    yield* sql`INSERT INTO canvas_cards(tab_id, card_id, type, type_version, version, content) VALUES (${tabId}, ${APP_CARD_ID}, ${PROTOTYPE_CARD_TYPE}, ${typeVersion}, 0, ${serializedContent})`;
    yield* initAppDataStateInTx(sql, {
      tabId,
      content: copiedContent,
      serializedContent,
      now,
    });
    if (chat) {
      yield* sql`INSERT INTO canvas_chat(tab_id, card_id, harness, harness_session, running, items, turn, updated_at)
        VALUES (${tabId}, ${APP_CARD_ID}, ${chat.harness}, NULL, 0, ${chat.items}, NULL, ${now})`;
      for (const image of chat.images) {
        yield* sql`INSERT INTO canvas_chat_images(id, tab_id, card_id, media_type, bytes, width, height, name, created_at)
          VALUES (${image.id}, ${tabId}, ${APP_CARD_ID}, ${image.media_type}, ${image.bytes}, ${image.width}, ${image.height}, ${image.name}, ${image.created_at})`;
      }
    }
    return tab;
  });
}

/** Creates a permanent standalone app tab backed by one empty prototype card, starting in Edit mode. */
export function createAppTab(
  sql: Sql,
  { groupId, title = "Untitled app" }: { groupId: string; title?: string },
) {
  const contract = findCardType(PROTOTYPE_CARD_TYPE)!;
  return sql.withTransaction(
    insertAppTab(sql, {
      groupId,
      title,
      typeVersion: contract.version,
      content: contract.empty(),
      mode: "edit",
    }),
  );
}

function resolveBoardTitle(boardJson: string | undefined, cardId: string): string {
  const board = boardJson ? (JSON.parse(boardJson) as Record<string, BoardCard>) : {};
  return board[cardId]?.title?.trim() || "Untitled app";
}

/**
 * Clears history-bound turn changes (Promote does not copy `canvas_history`), settles any
 * lingering in-flight items, and remaps referenced chat images to fresh UUIDs so the promoted
 * app owns an independent copy of every pasted screenshot.
 */
function sanitizePromotedChat(
  itemsJson: string,
  sourceImages: readonly CopiedChatImageRow[],
): { items: string; images: CopiedChatImageRow[] } {
  const byId = new Map(sourceImages.map((row) => [row.id, row]));
  const remapped = new Map<string, string>();
  const copiedImages: CopiedChatImageRow[] = [];
  const items = JSON.parse(itemsJson) as ChatItem[];
  const sanitized: ChatItem[] = items.map((item) => {
    if (item.kind === "turn") return { ...item, changes: [] };
    if (item.kind === "approval" && item.state === "pending") return { ...item, state: "denied" };
    if (item.kind === "tool" && item.state === "running") return { ...item, state: "failed" };
    if (item.kind === "message" && item.images?.length) {
      const nextImages: ChatImageRef[] = [];
      for (const ref of item.images) {
        const sourceRow = byId.get(ref.id);
        if (!sourceRow) continue;
        let nextId = remapped.get(ref.id);
        if (!nextId) {
          nextId = randomUUID();
          remapped.set(ref.id, nextId);
          copiedImages.push({ ...sourceRow, id: nextId });
        }
        nextImages.push({ ...ref, id: nextId });
      }
      const { images: _old, ...rest } = item;
      return nextImages.length > 0 ? { ...rest, images: nextImages } : rest;
    }
    return item;
  });
  return { items: JSON.stringify(sanitized), images: copiedImages };
}

/**
 * Copies a Canvas prototype card's title, records, and visible chat history into a new permanent
 * app tab in one atomic transaction. The source Canvas card remains untouched.
 */
export function promotePrototypeToApp(
  sql: Sql,
  { sourceTabId, sourceCardId }: { sourceTabId: string; sourceCardId: string },
) {
  return sql.withTransaction(
    Effect.gen(function* () {
      const [sourceTabRow] = yield* sql<{
        document: string | null;
      }>`SELECT document FROM live_tabs WHERE id = ${sourceTabId} AND trashed_at IS NULL`;
      if (!sourceTabRow?.document)
        return yield* Effect.fail(new Error("This canvas is no longer available."));
      const sourceTab = decode(Tab, JSON.parse(sourceTabRow.document));
      const [cardRow] = yield* sql<{
        type: string;
        type_version: number;
        content: string;
      }>`SELECT type, type_version, content FROM canvas_cards WHERE tab_id = ${sourceTabId} AND card_id = ${sourceCardId} AND deleted_at IS NULL`;
      if (!cardRow) return yield* Effect.fail(new Error("This prototype card is gone."));
      if (cardRow.type !== PROTOTYPE_CARD_TYPE)
        return yield* Effect.fail(new Error("Only prototype cards can be promoted to an app."));
      const [boardRow] = yield* sql<{
        document: string;
      }>`SELECT document FROM canvas_boards WHERE tab_id = ${sourceTabId}`;
      const content = JSON.parse(cardRow.content) as CardContent;
      const hasScreen = Object.values(content).some((record) => record.type === "screen");
      const [chatRow] = yield* sql<{
        harness: string | null;
        running: number;
        items: string;
      }>`SELECT harness, running, items FROM canvas_chat WHERE tab_id = ${sourceTabId} AND card_id = ${sourceCardId}`;
      if (chatRow?.running === 1)
        return yield* Effect.fail(new Error("Wait for the current turn to finish."));
      const promotedChat = chatRow
        ? sanitizePromotedChat(
            chatRow.items,
            yield* sql<CopiedChatImageRow>`SELECT id, media_type, bytes, width, height, name, created_at FROM canvas_chat_images WHERE tab_id = ${sourceTabId} AND card_id = ${sourceCardId}`,
          )
        : null;
      return yield* insertAppTab(sql, {
        groupId: sourceTab.groupId,
        title: resolveBoardTitle(boardRow?.document, sourceCardId),
        typeVersion: cardRow.type_version,
        content,
        mode: hasScreen ? "use" : "edit",
        chat:
          chatRow && promotedChat
            ? {
                harness: chatRow.harness,
                items: promotedChat.items,
                images: promotedChat.images,
              }
            : null,
      });
    }),
  );
}
