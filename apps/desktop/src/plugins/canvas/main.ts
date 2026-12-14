import { Schema } from "effect";
import { decode } from "@irudd-scope/protocol";
import { Uuid } from "../../workspace/contract.ts";
import type { MainPluginContext } from "../main-api.ts";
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
import type { CardImages } from "../../card-chat/card-image.ts";
import { cardThumbnails } from "./thumbnails.ts";

export function registerCanvasIpc(
  context: MainPluginContext,
  options: {
    images: CardImages;
    onCommitted?: () => void;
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
    options.onCommitted?.();
    window.webContents.send("scope:canvas-changed", {
      tabId,
      target,
      version: result.version,
      actor,
    } satisfies CanvasChanged);
    return result;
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
  handle("scope:canvas-toolbar", () => store.canvasToolbar());
  handle("scope:save-canvas-toolbar", (input) =>
    store.saveCanvasToolbar(decode(Schema.NullOr(CanvasToolbarState), input)),
  );
}
