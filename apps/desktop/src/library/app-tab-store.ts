import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import { decode } from "@irudd-scope/protocol";
import { APP_TAB_TYPE, BoardCard, type CardContent } from "../canvas-records/contract.ts";
import type { ChatItem } from "../card-chat/contract.ts";
import { prototypeParts } from "../prototype/assemble.ts";
import { PROTOTYPE_CARD_TYPE } from "../prototype/contract.ts";
import { Tab } from "../workspace/contract.ts";
import { findCardType } from "../plugins/canvas/cards/registry.ts";
import { appTabState } from "../plugins/app/contract.ts";
import { newIds } from "./canvas-store.ts";

type Sql = SqliteClient.SqliteClient;

function appBoardCard(title: string): BoardCard {
  return {
    type: PROTOTYPE_CARD_TYPE,
    title,
    x: 0,
    y: 0,
    w: 480,
    h: 320,
    z: "a",
  };
}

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
    chat?: { harness: string | null; items: string } | null;
  },
) {
  return Effect.gen(function* () {
    const now = Date.now();
    const tabId = randomUUID();
    yield* sql`INSERT INTO live_tabs(id, artifact_id, opened, document, position, permanent, last_visible_at, trashed_at, created_at)
      VALUES (${tabId}, NULL, 1, NULL, (SELECT coalesce(max(position), -1) + 1 FROM live_tabs WHERE opened = 1), 1, ${now}, NULL, ${now})`;
    const [cardId] = yield* newIds(sql, tabId, 1);
    yield* sql`UPDATE canvas_ids SET scope = '' WHERE tab_id = ${tabId} AND id = ${cardId}`;

    // Re-key copied prototype records with fresh IDs owned by the new app tab so later undo/redo
    // of deletes can re-put those IDs without colliding with the source canvas card.
    const entries = Object.entries(content);
    const copiedContent: CardContent = {};
    if (entries.length) {
      const recordIds = yield* newIds(sql, tabId, entries.length);
      yield* sql`UPDATE canvas_ids SET scope = ${cardId} WHERE tab_id = ${tabId} AND ${sql.in("id", recordIds)}`;
      for (let i = 0; i < entries.length; i++) {
        copiedContent[recordIds[i]!] = entries[i]![1];
      }
    }

    const tab: Tab = {
      id: tabId,
      groupId,
      type: APP_TAB_TYPE,
      title,
      state: appTabState(cardId, mode),
    };
    const serializedContent = JSON.stringify(copiedContent);
    yield* sql`UPDATE live_tabs SET document = ${JSON.stringify(tab)} WHERE id = ${tabId}`;
    yield* sql`INSERT INTO canvas_boards(tab_id, version, document) VALUES (${tabId}, 0, ${JSON.stringify({ [cardId]: appBoardCard(title) })})`;
    yield* sql`INSERT INTO canvas_cards(tab_id, card_id, type, type_version, version, content) VALUES (${tabId}, ${cardId}, ${PROTOTYPE_CARD_TYPE}, ${typeVersion}, 0, ${serializedContent})`;
    const initialDataVersion = prototypeParts(copiedContent).meta.dataVersion;
    yield* sql`INSERT INTO app_data_state(tab_id, data_version, last_matched_code_version, last_matched_code_content, updated_at)
      VALUES (${tabId}, ${initialDataVersion}, 0, ${serializedContent}, ${now})`;
    if (chat) {
      yield* sql`INSERT INTO canvas_chat(tab_id, card_id, harness, harness_session, running, items, turn, updated_at)
        VALUES (${tabId}, ${cardId}, ${chat.harness}, NULL, 0, ${chat.items}, NULL, ${now})`;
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
 * Clears history-bound turn changes (Promote does not copy `canvas_history`) and settles any
 * lingering in-flight items so the promoted app's copied chat starts clean.
 */
function sanitizePromotedChatItems(itemsJson: string): string {
  const items = JSON.parse(itemsJson) as ChatItem[];
  const sanitized: ChatItem[] = items.map((item) => {
    if (item.kind === "turn") return { ...item, changes: [] };
    if (item.kind === "approval" && item.state === "pending") return { ...item, state: "denied" };
    if (item.kind === "tool" && item.state === "running") return { ...item, state: "failed" };
    return item;
  });
  return JSON.stringify(sanitized);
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
      return yield* insertAppTab(sql, {
        groupId: sourceTab.groupId,
        title: resolveBoardTitle(boardRow?.document, sourceCardId),
        typeVersion: cardRow.type_version,
        content,
        mode: hasScreen ? "use" : "edit",
        chat: chatRow
          ? { harness: chatRow.harness, items: sanitizePromotedChatItems(chatRow.items) }
          : null,
      });
    }),
  );
}
