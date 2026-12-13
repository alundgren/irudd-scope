import { app, shell } from "electron";
import { Schema } from "effect";
import { decode } from "@irudd-scope/protocol";
import { Uuid } from "../../workspace/contract.ts";
import type { MainPluginContext } from "../main-api.ts";
import { homedir } from "node:os";
import { findProgram } from "@irudd-scope/harnesses";
import { harnessPath } from "../../harnesses.ts";
import { claudeHarness } from "./chat/claude.ts";
import { codexHarness } from "./chat/codex.ts";
import { scriptedHarness } from "./chat/scripted.ts";
import { cardImages } from "./chat/card-image.ts";
import { cardToolService } from "./chat/card-tools.ts";
import { ChatPanelState } from "./chat/contract.ts";
import { registerCardChat } from "./chat/view.ts";
import { cardThumbnails } from "./thumbnails.ts";
import {
  CanvasBlobPutMeta,
  CanvasBlobReadRequest,
  CanvasChange,
  CanvasIdRequest,
  CanvasStep,
  CanvasThumbnailRequest,
  CanvasToolbarState,
  type CanvasActor,
  type CanvasChanged,
  type CanvasTarget,
  type CanvasWriteResult,
} from "./contract.ts";

export function registerCanvasIpc(context: MainPluginContext) {
  const { handle, artifacts, window, store } = context;
  const canvases = artifacts.canvases;
  // The open view applies the person's own edits first; this tells it about every committed one.
  const announce = (
    tabId: string,
    target: CanvasTarget,
    actor: CanvasActor,
    result: CanvasWriteResult,
  ) => {
    if (!result.ok || window.isDestroyed()) return result;
    sweepLater();
    window.webContents.send("scope:canvas-changed", {
      tabId,
      target,
      version: result.version,
      actor,
    } satisfies CanvasChanged);
    return result;
  };
  const path = harnessPath();
  const images = cardImages();
  const thumbnail = cardThumbnails(canvases, images);
  // Tests chat with a scripted agent, so the person's own programs are never looked for or started.
  const scripted = !app.isPackaged && process.env.SCOPE_TEST_SCRIPTED_CHAT === "1";
  const chat = registerCardChat(
    context,
    scripted
      ? [scriptedHarness()]
      : [
          claudeHarness({ program: () => findProgram("claude", homedir(), path), path }),
          codexHarness({ program: () => findProgram("codex", homedir(), path), path }),
        ],
    cardToolService(canvases, announce, images),
  );
  // Trimming board history can remove a deleted card for good, and with it its chat folder.
  let swept = 0;
  const sweepLater = () => {
    if (Date.now() - swept < 60_000) return;
    swept = Date.now();
    void chat.chats.sweep();
  };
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
  handle("scope:canvas-chat-panel", () => store.canvasChatPanel());
  handle("scope:save-canvas-chat-panel", (input) =>
    store.saveCanvasChatPanel(decode(Schema.NullOr(ChatPanelState), input)),
  );
  return {
    dispose: () => {
      chat.dispose();
      images.close();
    },
    removed: chat.removed,
  };
}
