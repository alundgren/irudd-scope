import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { SqliteClient } from "@effect/sql-sqlite-node";
import { ScopeError, decode } from "@irudd-scope/protocol";
import { Tab } from "../workspace/contract.ts";
import { CANVAS_TAB_TYPE, CanvasTabState, canvasTabState } from "../plugins/registry.ts";

type Sql = SqliteClient.SqliteClient;

/** Creates a new permanent empty canvas tab in `live_tabs` and `canvas_boards`. */
export function createCanvasTab(
  sql: Sql,
  { groupId, title = "Untitled canvas" }: { groupId: string; title?: string },
) {
  return sql.withTransaction(
    Effect.gen(function* () {
      const now = Date.now();
      const tabId = randomUUID();
      const tab: Tab = {
        id: tabId,
        groupId,
        type: CANVAS_TAB_TYPE,
        title,
        state: canvasTabState(),
      };
      yield* sql`INSERT INTO live_tabs(id, artifact_id, opened, document, position, permanent, last_visible_at, trashed_at, created_at)
        VALUES (${tabId}, NULL, 1, ${JSON.stringify(tab)}, (SELECT coalesce(max(position), -1) + 1 FROM live_tabs WHERE opened = 1), 1, ${now}, NULL, ${now})`;
      yield* sql`INSERT INTO canvas_boards(tab_id, version, document) VALUES (${tabId}, 0, '{}') ON CONFLICT(tab_id) DO NOTHING`;
      return tab;
    }),
  );
}

/** Updates a canvas tab's `state.data.open` card ID (or clears it to return to the board). */
export function setCanvasOpenCard(
  sql: Sql,
  { tabId, cardId }: { tabId: string; cardId: string | null },
) {
  return sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<{
        document: string | null;
        trashed_at: number | null;
      }>`SELECT document, trashed_at FROM live_tabs WHERE id = ${tabId} AND opened = 1`;
      if (!row?.document || row.trashed_at !== null) {
        return yield* Effect.fail(new ScopeError(404, "Canvas tab not found."));
      }
      const saved = decode(Tab, JSON.parse(row.document));
      if (saved.type !== CANVAS_TAB_TYPE) {
        return yield* Effect.fail(new ScopeError(400, "Tab is not a canvas."));
      }
      let currentState: CanvasTabState;
      try {
        currentState = decode(CanvasTabState, saved.state);
      } catch {
        currentState = canvasTabState();
      }
      const { open: _previous, ...restData } = currentState.data;
      const nextState: CanvasTabState = {
        version: 1,
        data: cardId ? { ...restData, open: cardId } : restData,
      };
      const { hidden: _hidden, ...visibleSaved } = saved;
      const nextTab: Tab = { ...visibleSaved, state: nextState };
      yield* sql`UPDATE live_tabs SET document = ${JSON.stringify(nextTab)} WHERE id = ${tabId}`;
      return nextTab;
    }),
  );
}
