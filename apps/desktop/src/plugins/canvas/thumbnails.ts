import type { CanvasThumbnail, CardContent } from "../../canvas-records/contract.ts";
import type { CanvasStore } from "../../library/canvas-store.ts";
import { findCardThumbnail } from "./cards/registry.ts";
import type { CardImages } from "../../card-chat/card-image.ts";

/** Thumbnails kept in memory, the least recently asked for going first. */
const KEPT = 200;

/**
 * Board thumbnails for card types that capture one offscreen. Each is captured once per card
 * version and kept in memory, so the board can ask whenever it draws a card without running
 * the card again.
 */
export function cardThumbnails(canvases: CanvasStore, images: CardImages) {
  const kept = new Map<string, { version: number; thumbnail: Promise<CanvasThumbnail | null> }>();

  async function capture(type: string, version: number, content: CardContent) {
    const frame = findCardThumbnail(type)?.(content);
    if (!frame) return null;
    // A thumbnail only helps, so a prototype that never starts or a stuck window leaves none.
    const ran = await images.run(frame).catch(() => null);
    return ran?.png ? { version, png: ran.png } : null;
  }

  return async function thumbnail(tabId: string, cardId: string) {
    const card = await canvases.card(tabId, cardId);
    if (!card || !findCardThumbnail(card.type)) return null;
    const id = `${tabId}/${cardId}`;
    const found = kept.get(id);
    kept.delete(id);
    const entry =
      found?.version === card.version
        ? found
        : {
            version: card.version,
            thumbnail: capture(card.type, card.version, card.content),
          };
    kept.set(id, entry);
    if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
    return entry.thumbnail;
  };
}
