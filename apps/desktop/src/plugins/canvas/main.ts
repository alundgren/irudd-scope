import { randomUUID } from "node:crypto";
import { shell } from "electron";
import { Schema } from "effect";
import { ScopeError, decode } from "@irudd-scope/protocol";
import type { CanvasesCommand, CanvasesReply } from "@irudd-scope/protocol/canvases";
import { Uuid } from "../../workspace/contract.ts";
import type { MainPluginContext } from "../main-api.ts";
import {
  BOARD_CARD_ID,
  CANVAS_TAB_TYPE,
  CanvasBlobPutMeta,
  CanvasBlobReadRequest,
  CanvasChange,
  CanvasIdRequest,
  CanvasStep,
  CanvasThumbnailRequest,
  CanvasToolbarState,
  type BoardCard,
  type CanvasActor,
  type CanvasChanged,
  type CanvasOp,
  type CanvasTarget,
  type CanvasWriteResult,
} from "../../canvas-records/contract.ts";
import { byOrder, keyBetween } from "../../canvas-records/order.ts";
import type { CardImages } from "../../card-chat/card-image.ts";
import type { CardToolService } from "../../card-chat/card-tools.ts";
import type { ChatTarget } from "../../card-chat/contract.ts";
import { arrange } from "./arrange.ts";
import { findCardType } from "./cards/registry.ts";
import { CanvasTabState, type CanvasTabUpdated } from "./contract.ts";
import { cardThumbnails } from "./thumbnails.ts";

const BOARD_TARGET = { board: true } as const;
const DEFAULT_CARD_SIZE = { w: 640, h: 400 };
const CARD_GAP = 40;

export function registerCanvasIpc(
  context: MainPluginContext,
  options: {
    images: CardImages;
    cardTools?: CardToolService;
    ensureExternalTurn?: (target: ChatTarget, preferredTurnId?: string) => string | undefined;
    resolveExternalTurn?: (
      target: ChatTarget,
      preferredTurnId?: string,
    ) => { target: ChatTarget; turnId: string } | undefined;
    recordExternalChanges?: (
      target: ChatTarget,
      changes: readonly string[],
      turnId: string,
    ) => void;
    onCommitted?: () => void;
  },
) {
  const { handle, artifacts, window, store, lifecycle, workspace } = context;
  const canvases = artifacts.canvases;
  // The open view applies the person's own edits first; this tells it about every committed one.
  const announce = (
    tabId: string,
    target: CanvasTarget,
    actor: CanvasActor,
    result: CanvasWriteResult,
  ) => {
    if (!result.ok || window.isDestroyed()) return result;
    options.onCommitted?.();
    window.webContents.send("scope:canvas-changed", {
      tabId,
      target,
      version: result.version,
      actor,
    } satisfies CanvasChanged);
    return result;
  };
  const announceTab = (updated: CanvasTabUpdated) => {
    if (!window.isDestroyed()) window.webContents.send("scope:canvas-tab-updated", updated);
  };
  const thumbnail = cardThumbnails(canvases, options.images);
  handle("scope:canvas-read", (input) => canvases.snapshot(decode(Uuid, input)));
  handle("scope:canvas-change", async (input) => {
    const change = decode(CanvasChange, input);
    return announce(change.tabId, change.target, "person", await canvases.change(change, "person"));
  });
  handle("scope:canvas-step", async (input) => {
    const step = decode(CanvasStep, input);
    return announce(step.tabId, step.target, "person", await canvases.step(step, "person"));
  });
  handle("scope:canvas-ids", (input) => {
    const { tabId, count } = decode(CanvasIdRequest, input);
    return canvases.reserveIds(tabId, count);
  });
  handle("scope:canvas-thumbnail", (input) => {
    const { tabId, cardId } = decode(CanvasThumbnailRequest, input);
    return thumbnail(tabId, cardId);
  });
  handle("scope:canvas-blob-put", (input) => {
    if (!input || typeof input !== "object" || !("bytes" in input))
      throw new Error("Image bytes are required.");
    const raw = (input as { bytes: unknown }).bytes;
    const bytes =
      raw instanceof Uint8Array
        ? raw
        : ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : null;
    if (!bytes) throw new Error("Image bytes must be a Uint8Array.");
    const { tabId, cardId, mime } = decode(CanvasBlobPutMeta, {
      tabId: (input as Record<string, unknown>).tabId,
      cardId: (input as Record<string, unknown>).cardId,
      mime: (input as Record<string, unknown>).mime,
    });
    return canvases.storeBlob(tabId, cardId, bytes, mime);
  });
  handle("scope:canvas-blob-read", (input) => {
    const { tabId, cardId, blobId } = decode(CanvasBlobReadRequest, input);
    return canvases.readBlob(tabId, cardId, blobId);
  });
  handle("scope:canvas-open-link", (input) => {
    const raw = decode(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)), input);
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("Invalid link URL.");
    }
    if (
      parsed.protocol !== "http:" &&
      parsed.protocol !== "https:" &&
      parsed.protocol !== "mailto:"
    ) {
      throw new Error("Only http, https, and mailto links can be opened.");
    }
    return shell.openExternal(parsed.toString());
  });
  handle("scope:canvas-toolbar", () => store.canvasToolbar());
  handle("scope:save-canvas-toolbar", (input) =>
    store.saveCanvasToolbar(decode(Schema.NullOr(CanvasToolbarState), input)),
  );

  async function canvasesCommand(command: CanvasesCommand): Promise<CanvasesReply> {
    if (command.action === "list") {
      const ws = await workspace();
      const canvasTabs = ws.tabs.filter((tab) => tab.type === CANVAS_TAB_TYPE);
      const list = await Promise.all(
        canvasTabs.map(async (tab) => {
          const snapshot = await canvases.snapshot(tab.id).catch(() => null);
          let openCardId: string | null = null;
          try {
            openCardId = decode(CanvasTabState, tab.state).data.open ?? null;
          } catch {
            openCardId = null;
          }
          const boardCards = snapshot
            ? Object.entries(snapshot.board.cards).toSorted(([, a], [, b]) => byOrder(a.z, b.z))
            : [];
          return {
            tabId: tab.id,
            title: tab.title,
            hidden: Boolean(tab.hidden),
            openCardId,
            cards: boardCards.map(([cardId, card]) => ({
              cardId,
              type: card.type,
              title: card.title,
              x: card.x,
              y: card.y,
              w: card.w,
              h: card.h,
              version: snapshot?.cards[cardId]?.version ?? 0,
            })),
          };
        }),
      );
      return { type: "list", canvases: list };
    }

    if (command.action === "create") {
      const tab = await lifecycle.createCanvasTab({
        ...(command.title ? { title: command.title } : {}),
      });
      announceTab({ tab, created: true });
      return { type: "created", tabId: tab.id, title: tab.title };
    }

    if (command.action === "add-card") {
      const snapshot = await canvases.snapshot(command.tabId).catch(() => null);
      if (!snapshot) throw new ScopeError(404, "Canvas tab not found.");
      const contract = findCardType(command.type);
      if (!contract) throw new ScopeError(400, `Unknown card type "${command.type}".`);
      const existing = Object.values(snapshot.board.cards);
      const topZ = existing
        .map((card) => card.z)
        .toSorted(byOrder)
        .at(-1);
      const w = Math.round(command.w ?? DEFAULT_CARD_SIZE.w);
      const h = Math.round(command.h ?? DEFAULT_CARD_SIZE.h);
      const x =
        command.x !== undefined
          ? Math.round(command.x)
          : existing.length
            ? Math.round(Math.max(...existing.map((card) => card.x + card.w)) + CARD_GAP)
            : 0;
      const y =
        command.y !== undefined
          ? Math.round(command.y)
          : existing.length
            ? Math.round(Math.min(...existing.map((card) => card.y)))
            : 0;
      const title = command.title?.trim() || contract.label;
      const value: BoardCard = {
        type: command.type,
        title,
        x,
        y,
        w,
        h,
        z: keyBetween(topZ, undefined),
      };
      const boardChatTarget: ChatTarget = { tabId: command.tabId, cardId: BOARD_CARD_ID };
      const resolvedTurn = options.resolveExternalTurn?.(boardChatTarget, command.turnId);
      const written = announce(
        command.tabId,
        BOARD_TARGET,
        "agent",
        await canvases.change(
          {
            tabId: command.tabId,
            requestId: `agent-add-card-${randomUUID().replaceAll("-", "")}`,
            target: BOARD_TARGET,
            base: snapshot.board.version,
            label: `Add ${title}`,
            ops: [{ op: "put", id: "$card", value }],
          },
          "agent",
          resolvedTurn
            ? {
                turnId: resolvedTurn.turnId,
                request: { action: "add-card", type: command.type, title, x, y, w, h },
                warnings: [],
              }
            : null,
        ),
      );
      if (!written.ok) throw new ScopeError(409, written.message);
      if (resolvedTurn) {
        options.recordExternalChanges?.(
          resolvedTurn.target,
          [`Added ${title}`],
          resolvedTurn.turnId,
        );
      }
      const cardId = written.refs.$card;
      if (!cardId) throw new ScopeError(500, "Scope could not create the card.");
      if (command.open) {
        const updatedTab = await lifecycle.setCanvasOpenCard({ tabId: command.tabId, cardId });
        announceTab({ tab: updatedTab, created: false });
      }
      const row = await canvases.card(command.tabId, cardId);
      return {
        type: "card-added",
        tabId: command.tabId,
        cardId,
        cardType: command.type,
        title,
        x,
        y,
        w,
        h,
        version: row?.version ?? 0,
      };
    }

    if (command.action === "open-card") {
      if (command.cardId !== null) {
        const card = await canvases.card(command.tabId, command.cardId);
        if (!card) throw new ScopeError(404, "Card not found on this canvas.");
      }
      const updatedTab = await lifecycle.setCanvasOpenCard({
        tabId: command.tabId,
        cardId: command.cardId,
      });
      announceTab({ tab: updatedTab, created: false });
      return { type: "card-opened", tabId: command.tabId, cardId: command.cardId };
    }

    if (command.action === "arrange") {
      const snapshot = await canvases.snapshot(command.tabId).catch(() => null);
      if (!snapshot) throw new ScopeError(404, "Canvas tab not found.");
      const ordered = Object.entries(snapshot.board.cards).toSorted(([, a], [, b]) =>
        byOrder(a.z, b.z),
      );
      const placed = arrange(ordered.map(([id, card]) => ({ id, ...card })));
      const ops: CanvasOp[] = [...placed]
        .filter(
          ([id, at]) => snapshot.board.cards[id].x !== at.x || snapshot.board.cards[id].y !== at.y,
        )
        .map(([id, at]) => ({ op: "set", id, fields: at }));
      if (ops.length) {
        const boardChatTarget: ChatTarget = { tabId: command.tabId, cardId: BOARD_CARD_ID };
        const resolvedTurn = options.resolveExternalTurn?.(boardChatTarget, command.turnId);
        const written = announce(
          command.tabId,
          BOARD_TARGET,
          "agent",
          await canvases.change(
            {
              tabId: command.tabId,
              requestId: `agent-arrange-${randomUUID().replaceAll("-", "")}`,
              target: BOARD_TARGET,
              base: snapshot.board.version,
              label: `Arrange ${ordered.length} cards`,
              ops,
            },
            "agent",
            resolvedTurn
              ? {
                  turnId: resolvedTurn.turnId,
                  request: { action: "arrange" },
                  warnings: [],
                }
              : null,
          ),
        );
        if (!written.ok) throw new ScopeError(409, written.message);
        if (resolvedTurn) {
          options.recordExternalChanges?.(
            resolvedTurn.target,
            [`Arranged ${ordered.length} cards`],
            resolvedTurn.turnId,
          );
        }
      }
      return { type: "arranged", tabId: command.tabId, count: ordered.length };
    }

    const cardTools = options.cardTools;
    if (!cardTools) throw new ScopeError(503, "Card tools are unavailable in this Scope.");
    const cardTarget: ChatTarget = { tabId: command.tabId, cardId: command.cardId };

    if (command.action === "card-read") {
      const { answer, version } = await cardTools.read(cardTarget, command.input ?? {});
      return {
        type: "card-tool",
        ok: answer.ok,
        text: answer.text,
        ...(answer.png ? { png: answer.png } : {}),
        ...(version !== undefined ? { version } : {}),
      };
    }

    if (command.action === "card-edit") {
      const resolved = options.resolveExternalTurn?.(cardTarget, command.turnId);
      const turnId =
        resolved?.turnId ??
        options.ensureExternalTurn?.(cardTarget, command.turnId) ??
        command.turnId ??
        `ext-${randomUUID().slice(0, 8)}`;
      const { answer, changes } = await cardTools.edit(
        cardTarget,
        turnId,
        {
          changes: command.changes,
          ...(command.version !== undefined ? { version: command.version } : {}),
          ...(command.requestId !== undefined ? { requestId: command.requestId } : {}),
        },
        undefined,
      );
      if (changes.length) {
        options.recordExternalChanges?.(resolved?.target ?? cardTarget, changes, turnId);
      }
      return {
        type: "card-tool",
        ok: answer.ok,
        text: answer.text,
        ...(answer.png ? { png: answer.png } : {}),
        ...(changes.length ? { changes } : {}),
      };
    }

    const answer = await cardTools.extra(cardTarget, command.tool, command.input ?? {});
    return {
      type: "card-tool",
      ok: answer.ok,
      text: answer.text,
      ...(answer.png ? { png: answer.png } : {}),
    };
  }

  return { canvasesCommand };
}
