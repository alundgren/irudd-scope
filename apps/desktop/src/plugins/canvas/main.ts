import { app } from "electron";
import { Schema } from "effect";
import { decode } from "@irudd-scope/protocol";
import { Uuid } from "../../workspace/contract.ts";
import type { MainPluginContext } from "../main-api.ts";
import { homedir } from "node:os";
import { findProgram } from "@irudd-scope/harnesses";
import { harnessPath } from "../../harnesses.ts";
import {
  CanvasChange,
  CanvasIdRequest,
  CanvasStep,
  CanvasThumbnailRequest,
  CanvasToolbarState,
  type CanvasActor,
  type CanvasChanged,
  type CanvasTarget,
  type CanvasWriteResult,
} from "../../canvas-records/contract.ts";
import { ChatPanelState } from "../../card-chat/contract.ts";
import { claudeHarness } from "./chat/claude.ts";
import { codexHarness } from "./chat/codex.ts";
import { scriptedHarness } from "./chat/scripted.ts";
import { cardImages } from "./chat/card-image.ts";
import { cardToolService } from "./chat/card-tools.ts";
import type { CardChatTurnEvent, ExtraChatToolsProvider } from "./chat/service.ts";
import { registerCardChat } from "./chat/view.ts";
import { cardThumbnails } from "./thumbnails.ts";

export function registerCanvasIpc(
  context: MainPluginContext,
  options?: {
    onTurnChange?: (event: CardChatTurnEvent) => void;
    extraTools?: ExtraChatToolsProvider;
    beforeEdit?: (target: { tabId: string; cardId: string }) => string | null;
  },
) {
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
    cardToolService(canvases, announce, images, { beforeEdit: options?.beforeEdit }),
    options?.onTurnChange,
    options?.extraTools,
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
